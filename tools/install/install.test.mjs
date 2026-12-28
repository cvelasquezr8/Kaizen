// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { coreUpdate, coreStrip } from './install.mjs';
import { layerFor } from './deps.mjs';
import { sensitiveKind } from '../../hooks/lib/path-policy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/');
const S = '<!-- kaizen-core:start -->';
const E = '<!-- kaizen-core:end -->';
const BAD = 'core markers must be one start line followed by one end line, stopped';

const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-install-')).replace(/\\/g, '/');
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const json = (p) => JSON.parse(read(p));

// A copy of the Kaizen folders the installer reads, with the script under test inside it (it finds its root from its own path).
// An install into a `.claude` folder ends by running the clone's doctor, which costs more than the install itself, so the
// root holds a stub that passes; a test that depends on what the doctor finds asks for the real one.
function fakeRoot({ doctor = 'stub' } = {}) {
  const root = tmp();
  for (const d of ['skills', 'agents', 'hooks', 'tools']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  fs.copyFileSync(`${REPO}/CORE.md`, `${root}/CORE.md`);
  fs.mkdirSync(`${root}/checks`);
  if (doctor === 'real') {
    // The doctor loads the liveness check by path from the clone; a root without it would fail the doctor.
    for (const f of ['doctor.mjs', 'liveness.mjs', 'liveness-scan.mjs', 'liveness-triggers.json', 'start-context.mjs']) fs.copyFileSync(`${REPO}/checks/${f}`, `${root}/checks/${f}`);
  } else write(`${root}/checks/doctor.mjs`, "console.log('doctor stub: nothing checked');\n");
  return root;
}
// A home folder with the target `<home>/.claude`; the target folder is not created.
function profile() {
  const home = tmp();
  return { home, target: `${home}/.claude` };
}
// Black box: the copied script as a child process.
function cli(root, args) {
  const r = spawnSync(process.execPath, [`${root}/tools/install/install.mjs`, ...args], { encoding: 'utf8', cwd: root });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
// Same script in this process with a chosen clock, so two steps of one test never share a backup stamp.
const modules = new Map();
async function step(root, args, second = 0) {
  if (!modules.has(root)) modules.set(root, await import(pathToFileURL(`${root}/tools/install/install.mjs`).href));
  const r = modules.get(root).execute(args, new Date(2026, 0, 1, 0, 0, second));
  return { code: r.code, out: r.out.join('\n'), err: r.err ?? '' };
}
const stamp = (second) => `20260101-0000${String(second).padStart(2, '0')}`;

// Every file (content hash, and mtime on request) and folder under dir.
function snap(dir, mtime = false) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = `${d}/${e.name}`;
      if (e.isSymbolicLink()) out[`${rel}${e.name}`] = 'link';
      else if (e.isDirectory()) { out[`${rel}${e.name}/`] = ''; walk(p, `${rel}${e.name}/`); }
      else out[`${rel}${e.name}`] = sha(fs.readFileSync(p)) + (mtime ? `:${fs.statSync(p).mtimeMs}` : '');
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}
const without = (o, prefix) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith(prefix)));

// Everything Kaizen owns, as `<target rel path>` -> source file.
function ownedFiles(root) {
  const m = {};
  const walk = (d, rel, to) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${d}/${e.name}`, `${rel}${e.name}/`, to);
      else m[`${to}${rel}${e.name}`] = `${d}/${e.name}`;
    }
  };
  for (const n of fs.readdirSync(`${root}/skills`)) walk(`${root}/skills/${n}`, '', `skills/${n}/`);
  walk(`${root}/agents`, '', 'agents/');
  walk(`${root}/hooks`, '', 'kaizen/hooks/');
  walk(`${root}/tools`, '', 'kaizen/tools/');
  m['kaizen/guards.json'] = `${root}/hooks/guards.default.json`;
  return m;
}
const SKILL = (n) => `---\r\nname: ${n}\r\ndescription: owner skill ${n}\r\n---\r\nbody\r\n`;
const SETTINGS = { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
const settingsText = (o) => `${JSON.stringify(o, null, 2)}\n`;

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
  const root = fakeRoot();
  const { home, target } = profile();
  for (const args of [['--bogus'], ['--target'], ['--target', '--yes'], ['--plan', '--yes'], ['stray'], ['--target', target, '--yes', '--plan']]) {
    const r = cli(root, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, /^usage: node tools\/install\/install\.mjs/);
  }
  assert.deepEqual(snap(home), {});
});

test('without --yes the plan is printed, nothing is written and the exit code is 2', () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const r = cli(root, ['--target', target]);
  assert.equal(r.code, 2);
  assert.match(r.out, /^core appended$/m);
  assert.match(r.out, /^write skills\/tdd\/SKILL\.md$/m);
  assert.match(r.out, /rerun with --yes to apply\s*$/);
  assert.deepEqual(snap(home), {});
});

test('--plan prints one line per action, writes nothing (no folder either) and exits 0', () => {
  const root = fakeRoot();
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
  const root = fakeRoot({ doctor: 'real' });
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
  assert.deepEqual(m.hooks.map((h) => h.event).sort(), ['InstructionsLoaded', 'PostToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'SessionEnd', 'Stop', 'SubagentStop', 'SubagentStop', 'UserPromptSubmit']);
  for (const h of m.hooks) {
    assert.ok(h.command.includes(`${target}/kaizen/hooks/`) && !h.command.includes('<KAIZEN_HOME>'));
    assert.ok(settings.hooks[h.event].some((g) => g.hooks.some((x) => x.command === h.command)));
  }
  assert.equal(settings.hooks.Stop.length, 2);

  // The owner skill is untouched; the old CLAUDE.md and settings.json are backed up.
  assert.equal(read(`${target}/skills/mine/SKILL.md`), SKILL('mine'));
  const [b] = fs.readdirSync(`${target}/kaizen/backups`);
  assert.deepEqual(Object.keys(snap(`${target}/kaizen/backups/${b}`)).filter((k) => !k.endsWith('/')).sort(), ['CLAUDE.md', 'settings.json']);
  assert.equal(read(`${target}/kaizen/backups/${b}/CLAUDE.md`), 'my notes\r\n');
  assert.deepEqual(m.backups, []);
  assert.deepEqual(Object.keys(snap(home)).filter((k) => k.startsWith('.claude') === false), []);
});

test('install into a missing target creates it, with no backups', () => {
  const root = fakeRoot();
  const { target } = profile();
  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(`${target}/kaizen/backups`));
  assert.ok(read(`${target}/CLAUDE.md`).startsWith(`${S}\r\n`));
  assert.deepEqual(Object.keys(json(`${target}/settings.json`)), ['hooks', 'env', 'permissions']);
});

test('worker profile target: a folder named .claude-worker gets the whole core, skips the doctor and runs no external tool', () => {
  const root = fakeRoot({ doctor: 'real' });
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
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/settings.json`, String.fromCharCode(0xfeff) + settingsText(SETTINGS));
  const r = cli(root, ['--target', target, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(json(`${target}/settings.json`).theme, 'dark');
});

test('a rerun makes no write at all: tree, bytes and mtimes are identical', async () => {
  const root = fakeRoot();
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
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/skills/tdd/SKILL.md`, 'owner tdd\r\n');
  const r = await step(root, ['--target', target, '--yes'], 0);
  assert.match(r.out, new RegExp(`^backup skills/tdd/SKILL\\.md -> kaizen/backups/${stamp(0)}/skills/tdd/SKILL\\.md$`, 'm'));
  assert.equal(read(`${target}/kaizen/backups/${stamp(0)}/skills/tdd/SKILL.md`), 'owner tdd\r\n');
  assert.deepEqual(fs.readFileSync(`${target}/skills/tdd/SKILL.md`), fs.readFileSync(`${root}/skills/tdd/SKILL.md`));
  assert.deepEqual(json(`${target}/kaizen/manifest.json`).backups, [{ path: 'skills/tdd/SKILL.md', backup: `kaizen/backups/${stamp(0)}/skills/tdd/SKILL.md` }]);
});

test('a backup that already exists stops the run with exit 1 before any write', async () => {
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot({ doctor: 'real' });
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
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, ['--target', target, '--yes'], 0)).code, 0);
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  // Only the uninstall backups remain: CLAUDE.md and settings.json as the install left them.
  assert.deepEqual(Object.keys(snap(target)).filter((k) => !k.endsWith('/')).sort(), [`kaizen/backups/${stamp(5)}/CLAUDE.md`, `kaizen/backups/${stamp(5)}/settings.json`]);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`) && !fs.existsSync(`${target}/settings.json`) && !fs.existsSync(`${target}/skills`) && !fs.existsSync(`${target}/agents`));
});

test('uninstall keeps owner-edited files and reports them, and needs the manifest', async () => {
  const root = fakeRoot();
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
  const root = fakeRoot();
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

// ---- correction batch: one regression test per finding ----
const yes = (target) => ['--target', target, '--yes'];
const manifestOf = (target) => json(`${target}/kaizen/manifest.json`);
const snippetHooks = (target) => {
  const home = path.resolve(target, 'kaizen').replace(/\\/g, '/');
  const sn = JSON.parse(read(`${REPO}/hooks/settings.snippet.json`).split('<KAIZEN_HOME>').join(home));
  return Object.entries(sn.hooks).flatMap(([event, gs]) => gs.map((group) => ({ event, group, command: group.hooks[0].command })));
};
const HOOKS_SHAPE = 'settings.json hooks must be an object of arrays, stopped';

test('[F1a] an owner file that is not in the manifest is backed up even when its bytes match Kaizen, and uninstall restores it', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/agents/worker.md`, read(`${root}/agents/worker.md`));
  const r = await step(root, yes(target), 0);
  assert.match(r.out, new RegExp(`^backup agents/worker\\.md -> kaizen/backups/${stamp(0)}/agents/worker\\.md$`, 'm'));
  assert.ok(manifestOf(target).backups.some((b) => b.path === 'agents/worker.md'));
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  assert.ok(fs.existsSync(`${target}/agents/worker.md`), 'the owner file is back');
});

test('[F1b] the manifest records every snippet hook command, also one that was already in settings.json', async () => {
  const root = fakeRoot({ doctor: 'real' });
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  assert.deepEqual(manifestOf(target).hooks.map((h) => h.event).sort(), ['InstructionsLoaded', 'PostToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'PreToolUse', 'SessionEnd', 'SubagentStop', 'SubagentStop', 'UserPromptSubmit']);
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
  assert.doesNotMatch(r.out, /^remove hook /m);
  assert.equal(json(`${target}/settings.json`).hooks.Stop.length, 1);
  assert.ok(manifestOf(target).hooks.some((h) => h.event === 'Stop'));
});

test('[F2] a link below the target stops install and plan before any write', () => {
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
  const real = tmp();
  const link = `${tmp()}/.claude`;
  fs.symlinkSync(real, link, 'junction');
  const r = await step(root, yes(link), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(fs.existsSync(`${real}/CLAUDE.md`));
});

test('[F3][F9] install then uninstall brings CLAUDE.md and settings.json back exactly', async () => {
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
  for (const args of [['--target', '', '--yes'], ['--target', '', '--plan']]) {
    const r = cli(root, args);
    assert.equal(r.code, 2);
    assert.match(r.err, /^usage: /);
  }
});

test('[F11] a settings.json of the wrong shape stops install and uninstall with exit 1 and no write', async () => {
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot({ doctor: 'real' });
  const { home } = profile();
  const r = cli(root, ['--target', `${home}/custom`, '--yes']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^doctor skipped: target is not a \.claude folder$/m);
  assert.doesNotMatch(r.out, /^OK core: /m);
});

// ---- overlay ----
const OWNER = 'owner rules line\r\nsecond line\r\n';
// A fake private overlay folder: never a real one.
function overlay(extra = {}) {
  const dir = tmp();
  const files = { 'owner-rules.md': OWNER, 'RTK.md': 'rtk\r\n', 'output-styles/terse.md': 'terse style\r\n', 'output-styles/deep/more.md': 'more style\r\n', ...extra };
  for (const [rel, text] of Object.entries(files)) if (text !== null) write(`${dir}/${rel}`, text);
  return dir;
}
const OVERLAY_FILES = ['RTK.md', 'output-styles/terse.md', 'output-styles/deep/more.md'];
const coreOf = (root) => fs.readFileSync(`${root}/CORE.md`, 'latin1');
const withOverlay = (target, dir) => ['--target', target, '--overlay', dir, '--yes'];

test('[overlay] a fresh install writes CLAUDE.md as the owner text plus the core block, and copies the overlay files', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay();
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const want = coreUpdate(OWNER, coreOf(root), root);
  assert.equal(want.status, 'appended');
  assert.deepEqual(fs.readFileSync(`${target}/CLAUDE.md`), Buffer.from(want.text, 'latin1'));
  assert.ok(read(`${target}/CLAUDE.md`).startsWith(`${OWNER}\r\n${S}\r\n`));
  for (const rel of OVERLAY_FILES) assert.deepEqual(fs.readFileSync(`${target}/${rel}`), fs.readFileSync(`${dir}/${rel}`), rel);
  const m = manifestOf(target);
  assert.deepEqual(m.core, { created: true, sep: want.sep, overlay: true });
  assert.equal(m.overlay, path.resolve(dir).replace(/\\/g, '/'));
  for (const rel of OVERLAY_FILES) assert.equal(m.files[rel], sha(fs.readFileSync(`${dir}/${rel}`)), rel);
  assert.ok(!('owner-rules.md' in m.files));
  assert.ok(!fs.existsSync(`${target}/owner-rules.md`));
  assert.deepEqual(m.backups, []);
});

test('[overlay] an owner-rules.md that already has the marker lines gets its block refreshed in place', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay({ 'owner-rules.md': `top\r\n${S}\r\nold\r\n${E}\r\nbottom\r\n` });
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const claude = read(`${target}/CLAUDE.md`);
  assert.ok(claude.startsWith(`top\r\n${S}\r\n`) && claude.includes(`KAIZEN_ROOT=${root}\r\n`));
  assert.ok(claude.endsWith(`${E}\r\nbottom\r\n`));
  assert.equal(claude.split(S).length, 2);
});

test('[overlay] bad marker lines in owner-rules.md stop with exit 1 and write nothing', () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay({ 'owner-rules.md': `${S}\r\nno end\r\n` });
  const r = cli(root, withOverlay(target, dir));
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(BAD));
  assert.deepEqual(snap(home), {});
});

test('[overlay] a rerun with the same overlay makes no write at all', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay();
  write(`${target}/CLAUDE.md`, 'pre-existing\r\n');
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const before = snap(home, true);
  const r = await step(root, withOverlay(target, dir), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^core up to date$/m);
  assert.doesNotMatch(r.out, /^(write|replace|backup|remove) /m);
  assert.deepEqual(snap(home, true), before);
});

test('[overlay] an existing CLAUDE.md is backed up, and uninstall puts it back byte for byte and removes the overlay files', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const original = Buffer.from('caf\xe9 mine\nno trailing newline', 'latin1');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(`${target}/CLAUDE.md`, original);
  write(`${target}/RTK.md`, 'my own rtk\r\n');
  const pre = snap(home);
  const dir = overlay();

  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, new RegExp(`^backup CLAUDE\\.md -> kaizen/backups/${stamp(0)}/CLAUDE\\.md$`, 'm'));
  assert.deepEqual(fs.readFileSync(`${target}/kaizen/backups/${stamp(0)}/CLAUDE.md`), original);
  assert.deepEqual(manifestOf(target).core, { created: false, sep: '\r\n', overlay: true });
  assert.ok(manifestOf(target).backups.some((b) => b.path === 'CLAUDE.md' && b.backup === `kaizen/backups/${stamp(0)}/CLAUDE.md`));
  assert.ok(manifestOf(target).backups.some((b) => b.path === 'RTK.md'));

  // A later overlay change is another backup of the owned CLAUDE.md, but the first record stays the owner's original.
  write(`${dir}/owner-rules.md`, 'changed rules\r\n');
  assert.equal((await step(root, withOverlay(target, dir), 3)).code, 0);
  assert.ok(read(`${target}/CLAUDE.md`).startsWith('changed rules\r\n'));
  assert.equal(manifestOf(target).backups.filter((b) => b.path === 'CLAUDE.md').length, 1);

  const u = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(fs.readFileSync(`${target}/CLAUDE.md`), original);
  for (const rel of OVERLAY_FILES.slice(1)) assert.ok(!fs.existsSync(`${target}/${rel}`), rel);
  assert.equal(read(`${target}/RTK.md`), 'my own rtk\r\n');
  assert.ok(!fs.existsSync(`${target}/output-styles`));
  assert.deepEqual(without(snap(home), '.claude/kaizen'), pre);
});

test('[overlay] uninstall deletes a CLAUDE.md the install created, and keeps an edited copy in the backups', async () => {
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
  write(`${target}/CLAUDE.md`, `${read(`${target}/CLAUDE.md`)}added by the owner\r\n`);
  const u = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`));
  assert.ok(read(`${target}/kaizen/backups/${stamp(5)}/CLAUDE.md`).endsWith('added by the owner\r\n'));
});

test('[overlay] a rerun without --overlay refreshes only the core block and leaves the overlay files and their records', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay();
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const abs = manifestOf(target).overlay;

  const same = await step(root, yes(target), 3);
  assert.equal(same.code, 0, same.out + same.err);
  assert.match(same.out, /^core up to date$/m);
  const before = snap(home, true);
  assert.doesNotMatch(same.out, /^(write|replace|backup|remove) /m);
  assert.deepEqual(snap(home, true), before);

  write(`${root}/CORE.md`, `${read(`${root}/CORE.md`)}extra core line\r\n`);
  const r = await step(root, yes(target), 6);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^core refreshed$/m);
  assert.doesNotMatch(r.out, /^remove /m);
  const claude = read(`${target}/CLAUDE.md`);
  assert.ok(claude.startsWith(`${OWNER}\r\n${S}`) && claude.includes('extra core line'));
  for (const rel of OVERLAY_FILES) assert.ok(fs.existsSync(`${target}/${rel}`) && rel in manifestOf(target).files, rel);
  assert.equal(manifestOf(target).overlay, abs);
  assert.deepEqual(manifestOf(target).core, { created: true, sep: coreUpdate(OWNER, coreOf(root), root).sep, overlay: true });

  // The uninstall still removes the whole file and the overlay files.
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 9)).code, 0);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`) && !fs.existsSync(`${target}/RTK.md`));
});

test('[overlay] a later run with an overlay that lost a file removes it when unchanged', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay();
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  fs.rmSync(`${dir}/RTK.md`);
  const r = await step(root, withOverlay(target, dir), 3);
  assert.match(r.out, /^remove RTK\.md$/m);
  assert.ok(!fs.existsSync(`${target}/RTK.md`) && fs.existsSync(`${target}/output-styles/terse.md`));
});

test('[overlay] only the files that exist are copied, and only .md files under output-styles', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay({ 'RTK.md': null, 'output-styles/deep/more.md': null, 'output-styles/notes.txt': 'not a style\r\n' });
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(`${target}/RTK.md`) && !fs.existsSync(`${target}/output-styles/notes.txt`));
  assert.equal(read(`${target}/output-styles/terse.md`), 'terse style\r\n');
});

test('[overlay] an about-me.md in the overlay folder is not an overlay file: it is not copied or recorded', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay({ 'about-me.md': 'about me\r\n' });
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(`${target}/about-me.md`));
  assert.ok(!('about-me.md' in manifestOf(target).files));
  assert.doesNotMatch(r.out, /about-me/);
});

test('[overlay] an about-me.md recorded by an earlier install is handled like any owned file that left the package', async () => {
  for (const edited of [false, true]) {
    const root = fakeRoot();
    const { target } = profile();
    const dir = overlay();
    assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
    // An earlier install recorded about-me.md as an overlay file.
    const text = 'about me from an earlier install\r\n';
    write(`${target}/about-me.md`, text);
    const m = manifestOf(target);
    m.files['about-me.md'] = sha(Buffer.from(text, 'latin1'));
    write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
    if (edited) write(`${target}/about-me.md`, `${text}owner edit\r\n`);

    const r = await step(root, withOverlay(target, dir), 3);
    assert.equal(r.code, 0, r.out + r.err);
    if (edited) {
      assert.match(r.out, /^keep owner-edited about-me\.md$/m);
      assert.equal(read(`${target}/about-me.md`), `${text}owner edit\r\n`);
    } else {
      assert.match(r.out, /^remove about-me\.md$/m);
      assert.ok(!fs.existsSync(`${target}/about-me.md`));
    }
    assert.ok(!('about-me.md' in manifestOf(target).files));
  }
});

test('[overlay] an about-me.md recorded by an earlier overlay install is handled on a rerun without --overlay', async () => {
  for (const edited of [false, true]) {
    const root = fakeRoot();
    const { target } = profile();
    assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
    const text = 'about me from an earlier install\r\n';
    write(`${target}/about-me.md`, text);
    const m = manifestOf(target);
    m.files['about-me.md'] = sha(Buffer.from(text, 'latin1'));
    write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
    if (edited) write(`${target}/about-me.md`, `${text}owner edit\r\n`);

    const r = await step(root, yes(target), 3);
    assert.equal(r.code, 0, r.out + r.err);
    if (edited) {
      assert.match(r.out, /^keep owner-edited about-me\.md$/m);
      assert.equal(read(`${target}/about-me.md`), `${text}owner edit\r\n`);
    } else {
      assert.match(r.out, /^remove about-me\.md$/m);
      assert.ok(!fs.existsSync(`${target}/about-me.md`));
    }
    assert.ok(!('about-me.md' in manifestOf(target).files));
    for (const rel of OVERLAY_FILES) assert.ok(fs.existsSync(`${target}/${rel}`) && rel in manifestOf(target).files, rel);
  }
});

test('[overlay] an overlay without owner-rules.md stops with exit 1 and writes nothing', () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay({ 'owner-rules.md': null });
  for (const mode of ['--yes', '--plan']) {
    const r = cli(root, ['--target', target, '--overlay', dir, mode]);
    assert.equal(r.code, 1, mode);
    assert.match(r.out, /^overlay has no owner-rules\.md, stopped$/m);
  }
  assert.deepEqual(snap(home), {});
});

test('[overlay] --overlay with an empty value, a missing folder or a link is a usage error', () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay();
  const link = `${tmp()}/link`;
  let linked = true;
  try { fs.symlinkSync(dir, link, 'junction'); } catch { linked = false; }
  const cases = [['--overlay'], ['--overlay', ''], ['--overlay', '--yes'], ['--overlay', `${dir}/nope`], ['--overlay', `${dir}/owner-rules.md`], ['--uninstall', '--overlay', dir]];
  if (linked) cases.push(['--overlay', link]);
  for (const extra of cases) {
    const r = cli(root, ['--target', target, '--yes', ...extra]);
    assert.equal(r.code, 2, extra.join(' '));
    assert.match(r.err, /^usage: node tools\/install\/install\.mjs/);
  }
  assert.deepEqual(snap(home), {});
});

test('[overlay] a link inside the overlay stops with exit 1 and writes nothing', () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay();
  const outside = tmp();
  write(`${outside}/x.md`, 'x\r\n');
  fs.symlinkSync(outside, `${dir}/output-styles/linked`, 'junction');
  const r = cli(root, withOverlay(target, dir));
  assert.equal(r.code, 1);
  assert.match(r.out, /output-styles\/linked is a link, stopped/);
  assert.deepEqual(snap(home), {});
});

test('[overlay] a manifest with a wrong overlay or core.overlay type stops with exit 1', () => {
  const root = fakeRoot();
  for (const patch of [{ overlay: 5 }, { core: { created: true, sep: '', overlay: 'yes' } }]) {
    const { target } = profile();
    assert.equal(cli(root, yes(target)).code, 0);
    write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), ...patch }, null, 2)}\n`);
    const r = cli(root, yes(target));
    assert.equal(r.code, 1);
    assert.match(r.out, /^manifest is invalid, stopped$/m);
  }
});

// ---- overlay correction batch ----
const uninstallYes = (target) => ['--target', target, '--uninstall', '--yes'];

test('[overlay F1] plain install, then overlay install, then uninstall gives back the owner text exactly', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/CLAUDE.md`, 'mine\r\n');
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const r = await step(root, withOverlay(target, overlay()), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(manifestOf(target).core.created, false);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.equal(read(`${target}/CLAUDE.md`), 'mine\r\n');
});

test('[overlay F2] text the owner added to a Kaizen-created CLAUDE.md survives plain, overlay and uninstall without markers', async () => {
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  write(`${target}/CLAUDE.md`, `MY NOTES\r\n${read(`${target}/CLAUDE.md`)}`);
  assert.equal((await step(root, withOverlay(target, overlay()), 3)).code, 0);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  const back = read(`${target}/CLAUDE.md`);
  assert.ok(back.startsWith('MY NOTES\r\n'));
  assert.ok(!back.includes('kaizen-core'), back);
});

test('[overlay F2] a CLAUDE.md that plain created and nobody touched is deleted after overlay and uninstall', async () => {
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  assert.equal((await step(root, withOverlay(target, overlay()), 3)).code, 0);
  assert.deepEqual(manifestOf(target).core.created, true);
  assert.ok(!manifestOf(target).backups.some((b) => b.path === 'CLAUDE.md'));
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${target}/CLAUDE.md`));
});

test('[overlay F3] a plain rerun keeps the overlay record when the owner deleted the core block', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/CLAUDE.md`, 'ORIGINAL\r\n');
  assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
  const text = read(`${target}/CLAUDE.md`);
  write(`${target}/CLAUDE.md`, text.slice(0, text.indexOf(S)));
  assert.equal((await step(root, yes(target), 3)).code, 0);
  assert.equal(manifestOf(target).core.overlay, true);
  assert.equal(manifestOf(target).core.created, false);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.equal(read(`${target}/CLAUDE.md`), 'ORIGINAL\r\n');
});

test('[overlay F3] a plain rerun keeps the overlay record when the owner deleted CLAUDE.md', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/CLAUDE.md`, 'ORIGINAL\r\n');
  assert.equal((await step(root, withOverlay(target, overlay()), 0)).code, 0);
  fs.rmSync(`${target}/CLAUDE.md`);
  assert.equal((await step(root, yes(target), 3)).code, 0);
  assert.equal(manifestOf(target).core.overlay, true);
  assert.equal(manifestOf(target).core.created, false);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.equal(read(`${target}/CLAUDE.md`), 'ORIGINAL\r\n');
});

test('[overlay F4] an overlay equal to, containing or inside the target is a usage error with no write', () => {
  const root = fakeRoot();
  const equal = tmp();
  write(`${equal}/owner-rules.md`, OWNER);
  const outer = tmp();
  write(`${outer}/owner-rules.md`, OWNER);
  const inner = tmp();
  write(`${inner}/ov/owner-rules.md`, OWNER);
  const cases = [[equal, equal], [outer, `${outer}/sub/.claude`], [`${inner}/ov`, inner]];
  if (process.platform === 'win32') cases.push([equal, equal.toUpperCase()]);
  for (const [dir, target] of cases) {
    const before = [snap(equal), snap(outer), snap(inner)];
    for (const mode of ['--yes', '--plan']) {
      const r = cli(root, ['--target', target, '--overlay', dir, mode]);
      assert.equal(r.code, 2, `${dir} ${target} ${mode}`);
      assert.match(r.err, /^usage: node tools\/install\/install\.mjs/);
    }
    assert.deepEqual([snap(equal), snap(outer), snap(inner)], before);
  }
});

// ---- restore check and overlay output style ----
const probe = tmp();
write(`${probe}/a.txt`, 'x');
const caseSensitive = !fs.existsSync(`${probe}/A.TXT`);

test('[overlay] uninstall restores an owner file after the overlay renamed its own copy to another case', { skip: caseSensitive && 'needs a case-insensitive file system' }, async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay({ 'output-styles/STYLE.md': 'overlay style\r\n' });
  write(`${target}/output-styles/STYLE.md`, 'owner style\r\n');
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  fs.renameSync(`${dir}/output-styles/STYLE.md`, `${dir}/output-styles/style.md`);
  assert.equal((await step(root, withOverlay(target, dir), 3)).code, 0);
  assert.ok('output-styles/style.md' in manifestOf(target).files);
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.doesNotMatch(u.out, /restore skipped/);
  assert.equal(read(`${target}/output-styles/STYLE.md`), 'owner style\r\n');
});

// ---- overlay output style ----
const styleFile = (name) => `---\r\nname: ${name}\r\ndescription: a style\r\n---\r\nbody\r\n`;
const fragment = (o) => ({ 'settings.json': JSON.stringify(o) });
const onlyStyle = (name) => ({ 'output-styles/terse.md': styleFile(name), 'output-styles/deep/more.md': null });
const settingsOf = (target) => json(`${target}/settings.json`);

test('[style] the overlay settings.json fragment names the style; any other key is reported and ignored', async () => {
  const root = fakeRoot({ doctor: 'real' });
  const { target } = profile();
  write(`${target}/settings.json`, settingsText({ theme: 'dark' }));
  const dir = overlay(fragment({ outputStyle: 'Fancy', theme: 'light', model: 'x' }));
  const r = await step(root, withOverlay(target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(settingsOf(target).outputStyle, 'Fancy');
  assert.equal(settingsOf(target).theme, 'dark');
  assert.ok(!('model' in settingsOf(target)));
  assert.match(r.out, /^ignore settings key theme$/m);
  assert.match(r.out, /^ignore settings key model$/m);
  assert.doesNotMatch(r.out, /ignore settings key outputStyle/);
  assert.match(r.out, new RegExp(`^backup settings\\.json -> kaizen/backups/${stamp(0)}/settings\\.json$`, 'm'));
  assert.deepEqual(manifestOf(target).outputStyle, { value: 'Fancy', hadPrevious: false, previous: null });
  assert.ok(!('settings.json' in manifestOf(target).files));
});

test('[style] without a fragment, the name: of the only output-styles/*.md names the style; the fragment wins', async () => {
  for (const [extra, want] of [[onlyStyle('Terse'), 'Terse'], [{ ...onlyStyle('Terse'), ...fragment({ outputStyle: 'Fancy' }) }, 'Fancy'],
    [{ ...onlyStyle('Terse'), 'output-styles/deep/more.md': styleFile('Deep') }, 'Terse']]) {
    const root = fakeRoot();
    const { target } = profile();
    assert.equal((await step(root, withOverlay(target, overlay(extra)), 0)).code, 0);
    assert.equal(settingsOf(target).outputStyle, want);
    assert.equal(manifestOf(target).outputStyle.value, want);
  }
  // Two styles side by side and no style file: no style is named.
  for (const extra of [{ 'output-styles/other.md': styleFile('Other'), 'output-styles/terse.md': styleFile('Terse'), 'output-styles/deep/more.md': null }, { 'output-styles/terse.md': null, 'output-styles/deep/more.md': null }]) {
    const root = fakeRoot();
    const { target } = profile();
    assert.equal((await step(root, withOverlay(target, overlay(extra)), 0)).code, 0);
    assert.ok(!('outputStyle' in settingsOf(target)) && !('outputStyle' in manifestOf(target)), JSON.stringify(Object.keys(extra)));
  }
});

test('[style] uninstall restores the previous value, or deletes the key and the settings.json the install created', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, settingsText({ ...SETTINGS, outputStyle: 'Mine' }));
  const pre = snap(home);
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  assert.deepEqual(manifestOf(target).outputStyle, { value: 'Terse', hadPrevious: true, previous: 'Mine' });
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(settingsOf(target), { ...SETTINGS, outputStyle: 'Mine' });
  assert.deepEqual(without(snap(home), '.claude/kaizen'), pre);

  const fresh = profile();
  assert.equal((await step(root, withOverlay(fresh.target, dir), 0)).code, 0);
  assert.equal((await step(root, uninstallYes(fresh.target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${fresh.target}/settings.json`));
  const other = profile();
  write(`${other.target}/settings.json`, settingsText({ theme: 'dark' }));
  assert.equal((await step(root, withOverlay(other.target, dir), 0)).code, 0);
  assert.equal((await step(root, uninstallYes(other.target), 5)).code, 0);
  assert.deepEqual(settingsOf(other.target), { theme: 'dark' });
});

test('[style] a rerun with no change makes no write, and a plain rerun keeps the style and its record', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  const record = manifestOf(target).outputStyle;
  const before = snap(home, true);
  const again = await step(root, withOverlay(target, dir), 5);
  assert.equal(again.code, 0, again.out + again.err);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove|set) /m);
  assert.deepEqual(snap(home, true), before);
  const plain = await step(root, yes(target), 9);
  assert.equal(plain.code, 0, plain.out + plain.err);
  assert.equal(settingsOf(target).outputStyle, 'Terse');
  assert.deepEqual(manifestOf(target).outputStyle, record);
  assert.deepEqual(snap(home, true), before);
});

test('[style] a changed overlay style replaces ours but keeps the first previous value; one already set is not recorded', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText({ outputStyle: 'Mine' }));
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${dir}/output-styles/terse.md`, styleFile('Terser'));
  assert.equal((await step(root, withOverlay(target, dir), 3)).code, 0);
  assert.equal(settingsOf(target).outputStyle, 'Terser');
  assert.deepEqual(manifestOf(target).outputStyle, { value: 'Terser', hadPrevious: true, previous: 'Mine' });

  const same = profile();
  write(`${same.target}/settings.json`, settingsText({ outputStyle: 'Terse' }));
  const r = await step(root, withOverlay(same.target, overlay(onlyStyle('Terse'))), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /^set outputStyle/m);
  assert.ok(!('outputStyle' in manifestOf(same.target)));
});

test('[style] an outputStyle the owner changed is kept by a rerun and by uninstall, and reported', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${target}/settings.json`, settingsText({ ...settingsOf(target), outputStyle: 'Owner' }));
  const r = await step(root, withOverlay(target, dir), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^keep owner-edited outputStyle$/m);
  assert.equal(settingsOf(target).outputStyle, 'Owner');
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.match(u.out, /^keep owner-edited outputStyle$/m);
  assert.deepEqual(settingsOf(target), { outputStyle: 'Owner' });
});

test('[style] an overlay run that names no style puts the old value back and drops the record, or keeps what the owner changed', async () => {
  const root = fakeRoot();
  const named = overlay(onlyStyle('Terse'));
  for (const [owner, want, line] of [[null, 'Mine', /^restore outputStyle Mine$/m], ['Owner', 'Owner', /^keep owner-edited outputStyle$/m]]) {
    const { target } = profile();
    write(`${target}/settings.json`, settingsText({ outputStyle: 'Mine' }));
    assert.equal((await step(root, withOverlay(target, named), 0)).code, 0);
    if (owner) write(`${target}/settings.json`, settingsText({ ...settingsOf(target), outputStyle: owner }));
    fs.rmSync(`${named}/output-styles/terse.md`);
    const r = await step(root, withOverlay(target, named), 3);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, line);
    assert.equal(settingsOf(target).outputStyle, want);
    assert.ok(!('outputStyle' in manifestOf(target)));
    write(`${named}/output-styles/terse.md`, styleFile('Terse'));
  }
  // No overlay without a style and no record: nothing to revert; a plain run keeps the record (tested above).
  const { target } = profile();
  const bare = { 'output-styles/terse.md': null, 'output-styles/deep/more.md': null };
  assert.equal((await step(root, withOverlay(target, overlay(bare)), 0)).code, 0);
  assert.doesNotMatch((await step(root, withOverlay(target, overlay(bare)), 3)).out, /outputStyle/);
});

test('[style C1] a previous outputStyle that is not a string comes back exactly after uninstall', async () => {
  const root = fakeRoot();
  const dir = overlay(onlyStyle('Terse'));
  for (const previous of [null, 5, {}, ['a'], false]) {
    const { target } = profile();
    const original = { outputStyle: previous, theme: 'dark' };
    write(`${target}/settings.json`, settingsText(original));
    assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
    assert.deepEqual(manifestOf(target).outputStyle, { value: 'Terse', hadPrevious: true, previous });
    assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
    assert.deepEqual(settingsOf(target), original, JSON.stringify(previous));
  }
  // An old record (previous without hadPrevious) is read as before: null means there was none.
  const { target } = profile();
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), outputStyle: { value: 'Terse', previous: null } }, null, 2)}\n`);
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${target}/settings.json`));
});

test('[style C2] a style file kept as owner-edited leaves outputStyle unchanged, even when the overlay renames the style', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const dir = overlay(onlyStyle('Terse'));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${target}/output-styles/terse.md`, `${styleFile('Terse')}owner edit\r\n`);
  write(`${dir}/output-styles/terse.md`, styleFile('Terser'));
  const r = await step(root, withOverlay(target, dir), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^keep owner-edited output-styles\/terse\.md$/m);
  assert.match(r.out, /^keep outputStyle Terse \(style file owner-edited\)$/m);
  assert.equal(settingsOf(target).outputStyle, 'Terse');
  assert.equal(manifestOf(target).outputStyle.value, 'Terse');
});

test('[style C3] the style name is read from the name: line only, without comment or quotes; no name falls back to the file name', async () => {
  const root = fakeRoot();
  for (const [text, want] of [
    ['---\r\nname: Terse # short\r\n---\r\nbody\r\n', 'Terse'],
    ['---\r\nname: "Terse"\r\n---\r\nbody\r\n', 'Terse'],
    ["---\r\nname: 'Terse' # c\r\n---\r\nbody\r\n", 'Terse'],
    ['---\r\nname:\r\ndescription: x\r\n---\r\nbody\r\n', 'terse'],
    ['---\r\ndescription: x\r\n---\r\nbody\r\n', 'terse'],
    ['no frontmatter\r\n', 'terse'],
  ]) {
    const { target } = profile();
    assert.equal((await step(root, withOverlay(target, overlay({ 'output-styles/terse.md': text, 'output-styles/deep/more.md': null })), 0)).code, 0);
    assert.equal(settingsOf(target).outputStyle, want, text);
  }
});

test('[style A10] uninstall with settings.json gone says the style was not restored, not that the owner edited it', async () => {
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, withOverlay(target, overlay(onlyStyle('Terse'))), 0)).code, 0);
  fs.rmSync(`${target}/settings.json`);
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.match(u.out, /^outputStyle not restored: settings\.json missing$/m);
  assert.doesNotMatch(u.out, /keep owner-edited outputStyle/);
});

test('[style] a fragment that is not an object, or has a bad outputStyle, or a bad manifest record stops with exit 1 and no write', () => {
  const root = fakeRoot();
  for (const text of ['[]', '{ nope', '{"outputStyle": 5}', '{"outputStyle": ""}']) {
    const { home, target } = profile();
    const r = cli(root, withOverlay(target, overlay({ 'settings.json': text })));
    assert.equal(r.code, 1, text);
    assert.match(r.out, /^overlay settings\.json must be an object whose outputStyle is a non-empty string, stopped$/m);
    assert.deepEqual(snap(home), {});
  }
  const { target } = profile();
  assert.equal(cli(root, yes(target)).code, 0);
  for (const bad of [{ value: 5, previous: null }, { value: 'x', previous: 5 }, 'x']) {
    write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), outputStyle: bad }, null, 2)}\n`);
    assert.match(cli(root, yes(target)).out, /^manifest is invalid, stopped$/m);
  }
});

// ---- migration of a hand-built profile ----
// The plugin-provided skill exists only as a fixture folder in the temp clone.
const PLUGIN_SKILL = 'ponytail';
const withPlugin = (enabled) => settingsText({ theme: 'dark', enabledPlugins: { 'ponytail@ponytail': enabled } });

test('a skill that an enabled plugin provides is skipped, and written again once the plugin is disabled', async () => {
  const root = fakeRoot({ doctor: 'real' });
  write(`${root}/skills/${PLUGIN_SKILL}/SKILL.md`, SKILL(PLUGIN_SKILL));
  const { target } = profile();
  write(`${target}/settings.json`, withPlugin(true));
  const plan = await step(root, ['--target', target, '--plan'], 0);
  assert.match(plan.out, /^skip skills\/ponytail: provided by plugin ponytail@ponytail$/m);
  assert.doesNotMatch(plan.out, /^write skills\/ponytail\//m);

  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 1, 'the doctor compares every Kaizen skill and no longer excuses a skipped one');
  assert.match(r.out, /^skip skills\/ponytail: provided by plugin ponytail@ponytail$/m);
  assert.match(r.out, /^BROKEN skills: .*ponytail \(missing\)/m);
  assert.ok(!fs.existsSync(`${target}/skills/${PLUGIN_SKILL}`));
  assert.ok(!Object.keys(manifestOf(target).files).some((k) => k.startsWith(`skills/${PLUGIN_SKILL}/`)));
  assert.ok(fs.existsSync(`${target}/skills/tdd/SKILL.md`), 'the other skills are written');

  write(`${target}/settings.json`, withPlugin(false));
  const back = await step(root, yes(target), 5);
  assert.doesNotMatch(back.out, /^skip skills\/ponytail/m);
  assert.match(back.out, /^write skills\/ponytail\/SKILL\.md$/m);
  assert.deepEqual(fs.readFileSync(`${target}/skills/${PLUGIN_SKILL}/SKILL.md`), fs.readFileSync(`${root}/skills/${PLUGIN_SKILL}/SKILL.md`));
});

// Kaizen hook entries registered from a clone path, with other hooks and look-alikes around them.
const clonePath = (name) => `node "/srv/clone/hooks/${name}/${name}.mjs"`;
const cloneWin = (name) => `node.exe "..\\clone\\hooks\\${name}\\${name}.mjs"`;
const OTHER = { matcher: 'Edit', hooks: [{ type: 'command', command: 'echo other', timeout: 3 }, { type: 'command', command: 'node "/srv/clone/hooks/memcheck-hook/other.mjs"' }, { type: 'command', command: 'node "/srv/clone/hooks/unknown-hook/unknown-hook.mjs"' }] };
const HAND_BUILT = {
  theme: 'dark',
  hooks: {
    PreToolUse: [{ matcher: 'Agent|Task|Bash', hooks: [{ type: 'command', command: clonePath('memcheck-hook'), timeout: 30 }] }, OTHER],
    PostToolUse: [{ matcher: 'Agent', hooks: [{ type: 'command', command: clonePath('watchdog-auto-start'), asyncRewake: true, timeout: 14400 }] }],
    Stop: [SETTINGS.hooks.Stop[0], { hooks: [{ type: 'command', command: cloneWin('task-close-check') }] }],
  },
};
const tailOf = (command) => /hooks[\\/]([^\\/]+)[\\/]\1\.mjs"/.exec(command)?.[1];
const commandsOf = (s) => Object.values(s.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));

test('Kaizen hook entries that run from another path are replaced by the installed ones, other hooks untouched', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(HAND_BUILT));
  const plan = await step(root, ['--target', target, '--plan'], 0);
  assert.match(plan.out, /^remove hook PreToolUse Agent\|Task\|Bash node "\/srv\/clone\/hooks\/memcheck-hook\/memcheck-hook\.mjs"$/m);

  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  const s = json(`${target}/settings.json`);
  const commands = commandsOf(s);
  for (const name of ['memcheck-hook', 'watchdog-auto-start', 'task-close-check']) {
    const mine = commands.filter((c) => tailOf(c) === name);
    assert.equal(mine.length, 1, name);
    assert.ok(mine[0].includes(`${target}/kaizen/hooks/${name}/`), mine[0]);
  }
  assert.ok(!commands.some((c) => c.includes('/srv/clone/hooks/memcheck-hook/memcheck-hook.mjs') || c.includes('..\\clone')));
  // Untouched entries: the whole group, with its look-alikes, and the owner's Stop group.
  assert.deepEqual(s.hooks.PreToolUse.find((g) => g.matcher === 'Edit'), OTHER);
  assert.deepEqual(s.hooks.Stop[0], SETTINGS.hooks.Stop[0]);
  assert.equal(s.theme, 'dark');
  assert.deepEqual(manifestOf(target).hooks.map((h) => h.command).sort(), snippetHooks(target).map((h) => h.command).sort());

  // A rerun finds nothing foreign and writes nothing.
  const before = snap(target, true);
  const again = await step(root, yes(target), 5);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove|hook add) /m);
  assert.deepEqual(snap(target, true), before);
});

test('uninstall puts the replaced hook entries back where they were', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText(HAND_BUILT));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const plan = await step(root, ['--target', target, '--uninstall', '--plan'], 5);
  assert.match(plan.out, /^restore hook PreToolUse node "\/srv\/clone\/hooks\/memcheck-hook\/memcheck-hook\.mjs"$/m);
  const r = await step(root, ['--target', target, '--uninstall', '--yes'], 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(json(`${target}/settings.json`), HAND_BUILT);
});

test('a replaced hook entry that shared a group with another hook is restored without losing either', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const shared = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo first' }, { type: 'command', command: clonePath('memcheck-hook'), timeout: 30 }, { type: 'command', command: 'echo last' }] };
  write(`${target}/settings.json`, settingsText({ hooks: { PreToolUse: [shared] } }));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const s = json(`${target}/settings.json`);
  assert.deepEqual(s.hooks.PreToolUse[0], { matcher: 'Bash', hooks: [shared.hooks[0], shared.hooks[2]] });
  assert.equal((await step(root, ['--target', target, '--uninstall', '--yes'], 5)).code, 0);
  const groups = json(`${target}/settings.json`).hooks.PreToolUse;
  assert.deepEqual(groups.flatMap((g) => g.hooks).map((h) => h.command).sort(), shared.hooks.map((h) => h.command).sort());
});

test('a manifest whose replaced hooks have the wrong shape stops with exit 1 and no write', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, settingsText(HAND_BUILT));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  for (const bad of ['x', [{ event: 'Stop' }], [{ event: 'Stop', at: 'a', group: {} }], [{ event: 'Stop', at: 0, group: [] }]]) {
    write(`${target}/kaizen/manifest.json`, `${JSON.stringify({ ...manifestOf(target), replaced: bad }, null, 2)}\n`);
    const before = snap(home, true);
    for (const args of [['--yes'], ['--plan'], ['--uninstall', '--yes']]) {
      const r = await step(root, ['--target', target, ...args], 6);
      assert.equal(r.code, 1, JSON.stringify(bad));
      assert.equal(r.out.trim(), 'manifest is invalid, stopped');
      assert.deepEqual(snap(home, true), before);
    }
  }
});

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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot(fixture);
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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
  const root = fakeRoot();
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

// ---- older Kaizen copies ----
const GIT_USER = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const git = (root, ...a) => {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', root, ...GIT_USER, ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commitAll = (root, msg) => { git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', msg); };
// A repo whose blobs are LF while the working tree is CRLF, like a Windows clone.
const gitInit = (root) => { git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'core.autocrlf', 'true'); commitAll(root, 'v1'); };
const INCIDENT = ['hooks/README.md', 'hooks/settings.snippet.json', 'tools/install/README.md', 'tools/install/install.test.mjs'];
const asTarget = (repo) => repo.replace(/^(hooks|tools)\//, 'kaizen/$1/');
// Version n of a file: the text plus a marker (blank lines for the JSON, which must stay valid).
const versionOf = (rel, text, n) => (rel.endsWith('.json') ? `${text.replace(/\s*$/, '\n')}${'\n'.repeat(n)}` : `${text}\r\nversion ${n}\r\n`);
const rootText = (root, rel) => fs.readFileSync(`${root}/${rel}`, 'utf8');
const OLD_NO_GIT = 'older Kaizen copy kept without usable git';

test('an older Kaizen copy is replaced or removed after a backup, and a real owner edit is kept', async () => {
  const root = fakeRoot();
  const { target } = profile();
  gitInit(root);
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const first = manifestOf(target);
  const v1 = Object.fromEntries([...INCIDENT, 'agents/qa-runner.md', 'agents/review-validator.md', 'agents/finding-verifier.md'].map((r) => [r, rootText(root, r)]));

  // v2 on main, a side branch merged with a version of its own, v3 on main (qa-runner gone), then a commit on a detached HEAD.
  git(root, 'checkout', '-q', '-b', 'side');
  write(`${root}/side-note.txt`, 'side\n');
  commitAll(root, 'side');
  git(root, 'checkout', '-q', 'main');
  for (const r of INCIDENT) write(`${root}/${r}`, versionOf(r, v1[r], 2));
  write(`${root}/agents/qa-runner.md`, versionOf('x.md', v1['agents/qa-runner.md'], 2));
  commitAll(root, 'v2');
  git(root, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  write(`${root}/agents/finding-verifier.md`, versionOf('x.md', v1['agents/finding-verifier.md'], 'merge'));
  commitAll(root, 'merge');
  write(`${root}/agents/finding-verifier.md`, v1['agents/finding-verifier.md']);
  for (const r of INCIDENT) write(`${root}/${r}`, versionOf(r, v1[r], 3));
  fs.rmSync(`${root}/agents/qa-runner.md`);
  commitAll(root, 'v3');
  git(root, 'checkout', '-q', '--detach');
  write(`${root}/agents/review-validator.md`, versionOf('x.md', v1['agents/review-validator.md'], 'detached'));
  commitAll(root, 'detached');
  const detached = rootText(root, 'agents/review-validator.md');
  write(`${root}/agents/review-validator.md`, v1['agents/review-validator.md']);

  // The target holds older copies (README in CRLF, the test file in LF) that the manifest hash does not match.
  const older = Object.fromEntries([
    ...INCIDENT.map((r) => [asTarget(r), r === 'tools/install/install.test.mjs' ? versionOf(r, v1[r], 2).replace(/\r\n/g, '\n') : versionOf(r, v1[r], 2)]),
    ['agents/review-validator.md', detached],
    ['agents/finding-verifier.md', versionOf('x.md', v1['agents/finding-verifier.md'], 'merge')],
  ]);
  const gone = versionOf('x.md', v1['agents/qa-runner.md'], 2);
  for (const [rel, text] of Object.entries({ ...older, 'agents/qa-runner.md': gone })) write(`${target}/${rel}`, text);
  // Real owner edits: bytes never committed, bytes of another path, an older text plus one space.
  const edits = {
    'agents/validator.md': 'owner version\r\n',
    'agents/local-docs-explorer.md': rootText(root, 'agents/web-researcher.md'),
    'agents/worker.md': `${rootText(root, 'agents/worker.md')} `,
  };
  for (const [rel, text] of Object.entries(edits)) write(`${target}/${rel}`, text);

  const r = await step(root, yes(target), 5);
  assert.deepEqual(fs.readFileSync(`${target}/kaizen/hooks/README.md`), fs.readFileSync(`${root}/hooks/README.md`), 'older copy replaced');
  assert.equal(r.err, '');
  assert.doesNotMatch(r.out, /stopped/);
  const owned = ownedFiles(root);
  const m = manifestOf(target);
  for (const [rel, text] of Object.entries(older)) {
    assert.match(r.out, new RegExp(`^backup ${rel.replace(/\./g, '\\.')} -> kaizen/backups/${stamp(5)}/${rel.replace(/\./g, '\\.')}$`, 'm'), rel);
    assert.match(r.out, new RegExp(`^replace ${rel.replace(/\./g, '\\.')}$`, 'm'), rel);
    assert.equal(read(`${target}/kaizen/backups/${stamp(5)}/${rel}`), text, `${rel} backup`);
    assert.deepEqual(fs.readFileSync(`${target}/${rel}`), fs.readFileSync(owned[rel]), `${rel} installed`);
    assert.equal(m.files[rel], sha(fs.readFileSync(owned[rel])), `${rel} manifest`);
  }
  assert.match(r.out, new RegExp(`^backup agents/qa-runner\\.md -> kaizen/backups/${stamp(5)}/agents/qa-runner\\.md$`, 'm'));
  assert.match(r.out, /^remove agents\/qa-runner\.md$/m);
  assert.equal(read(`${target}/kaizen/backups/${stamp(5)}/agents/qa-runner.md`), gone);
  assert.ok(!fs.existsSync(`${target}/agents/qa-runner.md`));
  assert.ok(!('agents/qa-runner.md' in m.files));
  assert.deepEqual(m.backups, [], 'the backups of Kaizen copies are not recorded for restore');
  for (const [rel, text] of Object.entries(edits)) {
    assert.match(r.out, new RegExp(`^keep owner-edited ${rel.replace(/\./g, '\\.')}$`, 'm'), rel);
    assert.equal(read(`${target}/${rel}`), text, rel);
    assert.equal(m.files[rel], first.files[rel], `${rel} keeps the old hash`);
  }

  // A rerun has nothing left to do except report the kept files.
  const before = snap(target, true);
  const again = await step(root, yes(target), 9);
  assert.doesNotMatch(again.out, /^(write|replace|backup|remove) /m);
  assert.match(again.out, /^keep owner-edited agents\/worker\.md$/m);
  assert.deepEqual(snap(target, true), before);
});

// An install whose clone holds the older text in its history but git cannot be used; the older copy stays owner-edited.
async function olderCopyFixture(withGit) {
  const root = fakeRoot();
  const { target } = profile();
  const rel = 'hooks/README.md';
  if (withGit) gitInit(root);
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const v1 = rootText(root, rel);
  write(`${root}/${rel}`, versionOf(rel, v1, 2));
  if (withGit) commitAll(root, 'v2');
  const old = versionOf(rel, v1, 2);
  write(`${root}/${rel}`, versionOf(rel, v1, 3));
  if (withGit) commitAll(root, 'v3');
  write(`${target}/${asTarget(rel)}`, old);
  return { root, target, old, hash: manifestOf(target).files[asTarget(rel)] };
}
const keptOlder = (r, f) => {
  assert.equal(r.err, '');
  assert.doesNotMatch(r.out, /stopped/);
  assert.match(r.out, /^keep owner-edited kaizen\/hooks\/README\.md$/m);
  assert.equal(read(`${f.target}/kaizen/hooks/README.md`), f.old);
  assert.equal(manifestOf(f.target).files['kaizen/hooks/README.md'], f.hash);
};

test(`${OLD_NO_GIT}: a clone with no git history`, async () => {
  const f = await olderCopyFixture(false);
  keptOlder(await step(f.root, yes(f.target), 5), f);
});

test(`${OLD_NO_GIT}: a clone whose .git is broken`, async () => {
  const f = await olderCopyFixture(true);
  fs.writeFileSync(`${f.root}/.git/HEAD`, 'garbage\n');
  keptOlder(await step(f.root, yes(f.target), 5), f);
});

test(`${OLD_NO_GIT}: no git executable on PATH`, async () => {
  const f = await olderCopyFixture(true);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
  env.PATH = path.dirname(process.execPath);
  assert.ok(spawnSync('git', ['--version'], { env }).error, 'the child process finds no git');
  const r = spawnSync(process.execPath, [`${f.root}/tools/install/install.mjs`, ...yes(f.target)], { encoding: 'utf8', cwd: f.root, env });
  keptOlder({ out: r.stdout, err: r.stderr }, f);
});

// ---- KAIZEN_ROOT in settings.json env ----
const rootLine = (root) => new RegExp(`^set env KAIZEN_ROOT ${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm');

test('KAIZEN_ROOT is set in the settings env and recorded, a rerun writes nothing, and uninstall removes it', async () => {
  const root = fakeRoot({ doctor: 'real' });
  const { home, target } = profile();
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, rootLine(root));
  assert.deepEqual(settingsOf(target).env, { KAIZEN_ROOT: root });
  assert.deepEqual(manifestOf(target).env, { KAIZEN_ROOT: root });

  const before = snap(home, true);
  const again = await step(root, yes(target), 5);
  assert.doesNotMatch(again.out, /env KAIZEN_ROOT|^(write|replace|backup|remove) /m);
  assert.deepEqual(snap(home, true), before);

  const u = await step(root, uninstallYes(target), 6);
  assert.equal(u.code, 0, u.out + u.err);
  assert.match(u.out, /^remove env KAIZEN_ROOT$/m);
  assert.ok(!fs.existsSync(`${target}/settings.json`), 'the install created settings.json and nothing else is left in it');
});

test('KAIZEN_ROOT already in the settings env is kept and not recorded, and other env keys are never touched', async () => {
  for (const [value, line] of [[undefined, /^set env KAIZEN_ROOT /m], ['/elsewhere/kaizen', /^keep existing env KAIZEN_ROOT$/m], ['same', null]]) {
    const root = fakeRoot();
    const { target } = profile();
    const env = { OTHER: 'keep', ...(value === undefined ? {} : { KAIZEN_ROOT: value === 'same' ? root : value }) };
    const original = { ...SETTINGS, env };
    write(`${target}/settings.json`, settingsText(original));
    const r = await step(root, yes(target), 0);
    assert.equal(r.code, 0, r.out + r.err);
    if (line) assert.match(r.out, line, String(value)); else assert.doesNotMatch(r.out, /env KAIZEN_ROOT/, String(value));
    assert.deepEqual(settingsOf(target).env, value === undefined ? { OTHER: 'keep', KAIZEN_ROOT: root } : env, String(value));
    assert.equal('env' in manifestOf(target), value === undefined, String(value));
    const again = await step(root, yes(target), 5);
    assert.doesNotMatch(again.out, /^(write|replace|backup|remove|set) /m, String(value));
    const u = await step(root, uninstallYes(target), 6);
    assert.equal(u.code, 0, u.out + u.err);
    assert.deepEqual(settingsOf(target), original, `${value}: uninstall leaves the owner's env as it was`);
  }
});

test('KAIZEN_ROOT changed by the owner after the install is kept by a rerun and by uninstall, and the record is dropped', async () => {
  const root = fakeRoot();
  const rerun = profile();
  assert.equal((await step(root, yes(rerun.target), 0)).code, 0);
  write(`${rerun.target}/settings.json`, settingsText({ ...settingsOf(rerun.target), env: { KAIZEN_ROOT: '/owner/choice' } }));
  const r = await step(root, yes(rerun.target), 5);
  assert.match(r.out, /^keep owner-edited env KAIZEN_ROOT$/m);
  assert.equal(settingsOf(rerun.target).env.KAIZEN_ROOT, '/owner/choice');
  assert.ok(!('env' in manifestOf(rerun.target)), 'the record is dropped');
  const u = await step(root, uninstallYes(rerun.target), 6);
  assert.equal(u.code, 0, u.out + u.err);
  assert.doesNotMatch(u.out, /^remove env KAIZEN_ROOT$/m);
  assert.deepEqual(settingsOf(rerun.target), { env: { KAIZEN_ROOT: '/owner/choice' } });

  // Uninstall straight after the change reports it and keeps the value too.
  const direct = profile();
  assert.equal((await step(root, yes(direct.target), 0)).code, 0);
  write(`${direct.target}/settings.json`, settingsText({ ...settingsOf(direct.target), env: { KAIZEN_ROOT: '/owner/choice' } }));
  const d = await step(root, uninstallYes(direct.target), 6);
  assert.equal(d.code, 0, d.out + d.err);
  assert.match(d.out, /^keep owner-edited env KAIZEN_ROOT$/m);
  assert.deepEqual(settingsOf(direct.target), { env: { KAIZEN_ROOT: '/owner/choice' } });
});

test('KAIZEN_ROOT follows the clone when it moves, while it is still the recorded value', async () => {
  const first = fakeRoot();
  const moved = fakeRoot();
  const { target } = profile();
  assert.equal((await step(first, yes(target), 0)).code, 0);
  const r = await step(moved, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, rootLine(moved));
  assert.deepEqual(settingsOf(target).env, { KAIZEN_ROOT: moved });
  assert.deepEqual(manifestOf(target).env, { KAIZEN_ROOT: moved });
  const again = await step(moved, yes(target), 9);
  assert.doesNotMatch(again.out, /env KAIZEN_ROOT/);
  const u = await step(moved, uninstallYes(target), 10);
  assert.match(u.out, /^remove env KAIZEN_ROOT$/m);
});

test('a settings.json env that is not an object, or a KAIZEN_ROOT that is not a string, stops with exit 1 and no write', async () => {
  const root = fakeRoot();
  for (const env of [[], 'text', null, { KAIZEN_ROOT: 5 }, { KAIZEN_ROOT: ['/x'] }]) {
    const { home, target } = profile();
    write(`${target}/settings.json`, settingsText({ ...SETTINGS, env }));
    const before = snap(home, true);
    for (const args of [yes(target), [...yes(target).slice(0, 2), '--plan']]) {
      const r = await step(root, args, 0);
      assert.equal(r.code, 1, JSON.stringify(env));
      assert.match(r.out, /^settings\.json env must be an object of strings, stopped$/m);
      assert.deepEqual(snap(home, true), before, JSON.stringify(env));
    }
  }
});

test('uninstall keeps the runtime data of the hooks (kaizen/logs and kaizen/state) byte for byte', async () => {
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const data = { 'kaizen/logs/runs.jsonl': '{"run":1}\r\n{"run":2}\r\n', 'kaizen/logs/nested/guards.jsonl': '{"verdict":"deny"}\n', 'kaizen/state/guards-s1.json': '{"count":3}' };
  for (const [rel, text] of Object.entries(data)) write(`${target}/${rel}`, text);
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  for (const [rel, text] of Object.entries(data)) assert.equal(fs.readFileSync(`${target}/${rel}`, 'latin1'), text, rel);
  assert.ok(!fs.existsSync(`${target}/kaizen/manifest.json`));
});

// ---- deny rules ----
const SECRET_NAMES = ['.env', ...['local', 'development', 'production', 'test', 'staging'].map((n) => `.env.${n}`),
  ...['development', 'production', 'test', 'staging'].map((n) => `.env.${n}.local`),
  'auth.json', 'credentials.json', '.credentials.json', '.npmrc', '.netrc', '_netrc', '.git-credentials', '*.pem', '*.key', '*.pfx', '*.p12', 'id_rsa', 'id_ed25519'];
const RULES = [...SECRET_NAMES.map((n) => `//**/${n}`), '~/.ssh/**'].flatMap((p) => [`Read(${p})`, `Edit(${p})`]);
const denyOf = (target) => settingsOf(target).permissions?.deny ?? [];
const rulesFile = (root) => `${root}/tools/install/deny-rules.json`;
const denyLines = (out) => out.split('\n').filter((l) => /^(add|remove) deny /.test(l));
const PERMISSIONS = { allow: ['Bash(ls)'], deny: ['mcp__mine', RULES[0]], defaultMode: 'plan' };

test('[deny] deny-rules.json denies Read and Edit of every named secret file and matches no template file', () => {
  const rules = json(rulesFile(REPO));
  assert.deepEqual([...rules].sort(), [...RULES].sort());
  for (const rule of rules) {
    const name = /^(?:Read|Edit)\((?:\/\/\*\*|~\/\.ssh)\/([^/]+)\)$/.exec(rule)?.[1];
    assert.ok(name, rule);
    if (name === '**') continue;
    const re = new RegExp(`^${name.replace(/\./g, '\\.').replace(/\*/g, '[^/]*')}$`, 'i');
    for (const template of ['.env.example', '.env.sample', '.env.template']) assert.doesNotMatch(template, re, rule);
  }
});

test('[deny] a fresh install adds every rule and no other permissions key, and uninstall takes them out', async () => {
  const root = fakeRoot({ doctor: 'real' });
  const { target } = profile();
  const r = await step(root, yes(target), 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(settingsOf(target).permissions, { deny: json(rulesFile(root)) });
  assert.deepEqual(manifestOf(target).deny, { kaizen: json(rulesFile(root)), overlay: [] });
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.ok(!fs.existsSync(`${target}/settings.json`));
});

test('[deny] rules already there keep their place, only the missing ones are added, and uninstall removes only those', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const original = { ...SETTINGS, permissions: PERMISSIONS };
  write(`${target}/settings.json`, settingsText(original));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const added = RULES.filter((x) => x !== RULES[0]);
  const general = json(rulesFile(root)).filter((x) => x !== RULES[0]);
  assert.deepEqual(settingsOf(target).permissions, { ...PERMISSIONS, deny: [...PERMISSIONS.deny, ...general] });
  assert.equal(new Set(denyOf(target)).size, denyOf(target).length);
  assert.deepEqual([...manifestOf(target).deny.kaizen].sort(), added.sort());
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(settingsOf(target), original);
  assert.deepEqual(denyLines(u.out), general.map((x) => `remove deny ${x}`));
});

test('[deny] --plan prints one line per rule added or removed, and a second install prints and writes nothing', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  write(`${target}/settings.json`, settingsText({ permissions: PERMISSIONS }));
  const before = snap(home, true);
  const general = json(rulesFile(root)).filter((x) => x !== RULES[0]);
  const plan = await step(root, ['--target', target, '--plan'], 0);
  assert.deepEqual(denyLines(plan.out), general.map((x) => `add deny ${x}`));
  assert.deepEqual(snap(home, true), before);
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const installed = snap(home, true);
  const again = await step(root, yes(target), 5);
  assert.equal(again.code, 0, again.out + again.err);
  assert.deepEqual(denyLines(again.out), []);
  assert.deepEqual(snap(home, true), installed);
});

test('[deny] a rule dropped from deny-rules.json is removed only when the manifest says the installer added it', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(`${target}/settings.json`, settingsText({ permissions: { deny: ['Read(//**/mine)'] } }));
  write(rulesFile(root), JSON.stringify(['Read(//**/mine)', 'Read(//**/a)', 'Read(//**/b)']));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  write(rulesFile(root), JSON.stringify(['Read(//**/b)']));
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(denyLines(r.out), ['remove deny Read(//**/a)']);
  assert.deepEqual(denyOf(target), ['Read(//**/mine)', 'Read(//**/b)']);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/b)'], overlay: [] });
});

test('[deny] the overlay rules are added with the general ones, kept by a plain rerun and removed when the overlay drops them', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(rulesFile(root), JSON.stringify(['Read(//**/a)']));
  write(`${target}/settings.json`, settingsText({ permissions: { deny: ['mcp__mine'] } }));
  const own = (deny) => overlay(fragment({ permissions: { deny, allow: ['Bash(x)'] } }));
  const first = await step(root, withOverlay(target, own(['mcp__mine', 'mcp__browser', 'Read(//**/a)'])), 0);
  assert.equal(first.code, 0, first.out + first.err);
  assert.deepEqual(settingsOf(target).permissions, { deny: ['mcp__mine', 'Read(//**/a)', 'mcp__browser'] });
  assert.match(first.out, /^ignore settings key permissions\.allow$/m);
  assert.doesNotMatch(first.out, /^ignore settings key permissions$/m);
  assert.deepEqual(manifestOf(target).deny, { kaizen: [], overlay: ['mcp__browser', 'Read(//**/a)'] });

  const plain = await step(root, yes(target), 5);
  assert.deepEqual(denyLines(plain.out), []);
  assert.deepEqual(denyOf(target), ['mcp__mine', 'Read(//**/a)', 'mcp__browser']);

  const dropped = await step(root, withOverlay(target, own([])), 9);
  assert.equal(dropped.code, 0, dropped.out + dropped.err);
  assert.deepEqual(denyLines(dropped.out), ['remove deny mcp__browser']);
  assert.deepEqual(denyOf(target), ['mcp__mine', 'Read(//**/a)']);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/a)'], overlay: [] });
});

test('[deny] a manifest without the deny record still loads, and records nothing that was already there', async () => {
  const root = fakeRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const m = manifestOf(target);
  delete m.deny;
  write(`${target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(denyLines(r.out), []);
  assert.ok(!('deny' in manifestOf(target)));
  assert.equal((await step(root, uninstallYes(target), 9)).code, 0);
  assert.deepEqual(denyOf(target), json(rulesFile(root)));
});

test('[deny] a permissions value, deny list or deny record of the wrong shape stops with exit 1 and no write', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const good = read(`${target}/settings.json`);
  const stops = async (args, message, label) => {
    const before = snap(home, true);
    const r = await step(root, ['--target', target, ...args], 5);
    assert.equal(r.code, 1, `${label} ${args}`);
    assert.equal(r.out.trim(), message, `${label} ${args}`);
    assert.deepEqual(snap(home, true), before, label);
  };
  const bads = [[], 'text', null, { deny: 'x' }, { deny: null }, { deny: [1] }];
  for (const permissions of bads) {
    write(`${target}/settings.json`, settingsText({ permissions }));
    for (const args of [['--yes'], ['--plan'], ['--uninstall', '--yes']]) {
      await stops(args, 'settings.json permissions must be an object whose deny is an array of strings, stopped', JSON.stringify(permissions));
    }
  }
  write(`${target}/settings.json`, good);
  for (const permissions of bads) {
    await stops(['--overlay', overlay(fragment({ permissions })), '--yes'], 'overlay settings.json permissions must be an object whose deny is an array of strings, stopped', JSON.stringify(permissions));
  }
  const rules = read(rulesFile(root));
  for (const bad of ['{}', '[1]', 'not json']) {
    write(rulesFile(root), bad);
    await stops(['--yes'], 'tools/install/deny-rules.json must be an array of strings, stopped', bad);
  }
  write(rulesFile(root), rules);
  const manifest = manifestOf(target);
  for (const deny of [[], null, { kaizen: [] }, { kaizen: 'x', overlay: [] }, { kaizen: [], overlay: [1] }]) {
    write(`${target}/kaizen/manifest.json`, JSON.stringify({ ...manifest, deny }, null, 2));
    await stops(['--yes'], 'manifest is invalid, stopped', JSON.stringify(deny));
  }
});

test('[deny] a rule added to the same overlay folder after the install is recorded, and --plan prints the removal of a dropped one', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  const dir = overlay(fragment({ permissions: { deny: ['mcp__one'] } }));
  assert.equal((await step(root, withOverlay(target, dir), 0)).code, 0);
  write(`${dir}/settings.json`, JSON.stringify({ permissions: { deny: ['mcp__two'] } }));
  const before = snap(home, true);
  const plan = await step(root, ['--target', target, '--overlay', dir, '--plan'], 5);
  assert.deepEqual(denyLines(plan.out), ['remove deny mcp__one', 'add deny mcp__two']);
  assert.deepEqual(snap(home, true), before);
  assert.equal((await step(root, withOverlay(target, dir), 5)).code, 0);
  assert.deepEqual(manifestOf(target).deny.overlay, ['mcp__two']);
});

test('[deny] the other permissions keys survive install and uninstall when the owner has no deny list', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const original = { permissions: { allow: ['Bash(ls)'], defaultMode: 'plan' } };
  write(`${target}/settings.json`, settingsText(original));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  assert.deepEqual(settingsOf(target).permissions, { ...original.permissions, deny: json(rulesFile(root)) });
  assert.equal((await step(root, uninstallYes(target), 5)).code, 0);
  assert.deepEqual(settingsOf(target).permissions, original.permissions);
});

test('[deny] a missing deny-rules.json fails the run and writes nothing', async () => {
  const root = fakeRoot();
  const { home, target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  fs.rmSync(rulesFile(root));
  const before = snap(home, true);
  const r = await step(root, yes(target), 5);
  assert.equal(r.code, 1);
  assert.match(r.err, /deny-rules\.json/);
  assert.deepEqual(snap(home, true), before);
});

test('[deny] permissions.deny of the overlay is not reported as an ignored key', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const r = await step(root, ['--target', target, '--overlay', overlay(fragment({ permissions: { deny: ['mcp__x'] } })), '--plan'], 0);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /^ignore settings key/m);
});

test('[deny] a recorded rule the owner already took out prints no removal, on a rerun and on uninstall', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(rulesFile(root), JSON.stringify(['Read(//**/a)', 'Read(//**/b)', 'Read(//**/c)']));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const takeOut = (x) => write(`${target}/settings.json`, settingsText({ ...settingsOf(target), permissions: { deny: denyOf(target).filter((r) => r !== x) } }));
  takeOut('Read(//**/a)');
  write(rulesFile(root), JSON.stringify(['Read(//**/b)', 'Read(//**/c)']));
  assert.deepEqual(denyLines((await step(root, yes(target), 5)).out), []);
  takeOut('Read(//**/b)');
  assert.deepEqual(denyLines((await step(root, uninstallYes(target), 9)).out), ['remove deny Read(//**/c)']);
});

test('[deny] uninstall after plain, overlay and plain runs removes the rules of both lists and keeps the owner ones', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const original = { permissions: { deny: ['mcp__mine', RULES[1]], ask: ['Bash(rm *)'] } };
  write(`${target}/settings.json`, settingsText(original));
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const dir = overlay(fragment({ permissions: { deny: ['mcp__mine', 'mcp__browser', RULES[0]] } }));
  const o = await step(root, withOverlay(target, dir), 5);
  assert.deepEqual(denyLines(o.out), ['add deny mcp__browser']);
  assert.deepEqual(denyLines((await step(root, yes(target), 9)).out), []);
  assert.equal((await step(root, uninstallYes(target), 13)).code, 0);
  assert.deepEqual(settingsOf(target), original);
});

test('[deny] a rule keeps its owner while it moves between the overlay and the general list', async () => {
  const root = fakeRoot();
  const { target } = profile();
  const own = (deny) => overlay(fragment({ permissions: { deny } }));
  write(rulesFile(root), '["Read(//**/a)"]');
  write(`${target}/settings.json`, settingsText({ permissions: { deny: ['mine'] } }));
  assert.equal((await step(root, withOverlay(target, own(['x'])), 0)).code, 0);
  write(rulesFile(root), '["Read(//**/a)","x"]');
  assert.equal((await step(root, yes(target), 5)).code, 0);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/a)'], overlay: ['x'] });
  assert.equal((await step(root, withOverlay(target, own([])), 10)).code, 0);
  assert.deepEqual(manifestOf(target).deny, { kaizen: ['Read(//**/a)', 'x'], overlay: [] });
  write(rulesFile(root), '["Read(//**/a)"]');
  assert.deepEqual(denyLines((await step(root, yes(target), 15)).out), ['remove deny x']);
  assert.equal((await step(root, uninstallYes(target), 20)).code, 0);
  assert.deepEqual(denyOf(target), ['mine']);
});

test('[deny] an overlay rule the owner took out is not claimed again when the owner adds it back', async () => {
  const root = fakeRoot();
  const { target } = profile();
  write(rulesFile(root), '[]');
  write(`${target}/settings.json`, settingsText({ theme: 'dark' }));
  assert.equal((await step(root, withOverlay(target, overlay(fragment({ permissions: { deny: ['mine'] } }))), 0)).code, 0);
  const s = settingsOf(target);
  write(`${target}/settings.json`, settingsText({ ...s, permissions: undefined }));
  const plain = await step(root, yes(target), 5);
  assert.equal(plain.code, 0, plain.out + plain.err);
  assert.deepEqual(denyLines(plain.out), []);
  write(`${target}/settings.json`, settingsText({ ...settingsOf(target), permissions: { deny: ['mine'] } }));
  const u = await step(root, uninstallYes(target), 10);
  assert.equal(u.code, 0, u.out + u.err);
  assert.deepEqual(denyLines(u.out), []);
  assert.deepEqual(denyOf(target), ['mine']);
});

test('[deny] every name the deny rules cover is sensitive for the path policy too', () => {
  const names = json(rulesFile(REPO)).map((r) => /^(?:Read|Edit)\(\/\/\*\*\/(.+)\)$/.exec(r)?.[1]).filter(Boolean);
  for (const n of names) assert.ok(sensitiveKind(`/w/${n.replace('*', 'x')}`, { real: false, platform: 'linux', home: '/h' }), n);
});

// ---- --no-tools ----
// A fake external world where every command is logged and answers 127 (the tools are absent), and a doctor that exits 5
// (a required tool is absent): a run that plans, applies or checks the tools layer shows it.
function noToolsWorld() {
  const root = fakeRoot();
  write(`${root}/checks/doctor.mjs`, "console.log('doctor stub: required tool absent');\nprocess.exit(5);\n");
  const { home, target } = profile();
  const log = `${home}/calls.log`;
  const fake = `${tmp()}/fake.json`;
  write(fake, JSON.stringify({ platform: 'linux', arch: 'x64', home, results: {}, log }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [`${root}/tools/install/install.mjs`, '--target', target, ...args], { encoding: 'utf8', cwd: root, timeout: 300000, env: { ...process.env, KAIZEN_DEPS_FAKE: fake } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { target, log, run };
}
const TOOL_LINES = /^(present|install|upgrade|configure|verify|unsupported|failed|manual|not attempted|unchecked) /m;

test('--no-tools --plan prints the Kaizen lines only, runs no tool command and reads no tool values', () => {
  const w = noToolsWorld();
  const full = w.run('--plan');
  assert.match(full.out, TOOL_LINES, 'without the option this world has a tools layer');
  fs.rmSync(w.log);
  const r = w.run('--plan', '--no-tools');
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, TOOL_LINES);
  assert.ok(full.out.startsWith(r.out.trimEnd()), 'the Kaizen lines are unchanged');
  assert.ok(!fs.existsSync(w.log), 'no tool command ran');
  // The overlay values of the tools layer are not read either: a file that would stop a full run does not.
  const bad = overlay({ 'deps.local.json': JSON.stringify({ skip: ['engram'] }) });
  const withOverlayDir = w.run('--plan', '--no-tools', '--overlay', bad);
  assert.equal(withOverlayDir.code, 0, withOverlayDir.out + withOverlayDir.err);
  assert.match(w.run('--bogus').err, /^usage: .* \[--no-tools\]/);
});

test('--no-tools --yes installs Kaizen, runs no tool command and does not fail for an absent tool', () => {
  const w = noToolsWorld();
  const r = w.run('--yes', '--no-tools');
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, TOOL_LINES);
  assert.match(r.out, /^doctor stub: required tool absent$/m, 'the doctor still runs');
  assert.ok(fs.existsSync(`${w.target}/kaizen/manifest.json`));
  assert.ok(!fs.existsSync(w.log), 'no tool command ran');
});

test('--no-tools with --uninstall does what --uninstall does', () => {
  const w = noToolsWorld();
  assert.equal(w.run('--yes', '--no-tools').code, 0);
  const unstamped = (text) => text.replace(/\d{8}-\d{6}/g, 'STAMP');
  const plain = w.run('--uninstall', '--plan');
  const flagged = w.run('--uninstall', '--plan', '--no-tools');
  assert.equal(flagged.code, 0, flagged.err);
  assert.equal(unstamped(flagged.out), unstamped(plain.out));
  assert.equal(w.run('--uninstall', '--yes', '--no-tools').code, 0);
  assert.ok(!fs.existsSync(`${w.target}/kaizen/manifest.json`));
});

// ---- the scopes the doctor reads for a project target ----
// A child without the test context, whose home folder is a scratch user home. PATH is an empty folder, so no tool command
// can run even if a tools layer opened. `scopes` is what the doctor got after --home and --kaizen.
function scopeWorld({ doctor = 'args' } = {}) {
  const root = fakeRoot({ doctor: doctor === 'real' ? 'real' : 'stub' });
  if (doctor === 'args') write(`${root}/checks/doctor.mjs`, 'console.log(`doctor args: ${JSON.stringify(process.argv.slice(2))}`);\n');
  const [user, bin] = [tmp(), tmp()];
  const childEnv = (more = {}) => {
    const env = { ...process.env };
    for (const k of ['NODE_TEST_CONTEXT', 'KAIZEN_DEPS_FAKE', 'PATH', 'Path']) delete env[k];
    return Object.assign(env, { HOME: user, USERPROFILE: user, PATH: bin }, more);
  };
  const run = (target, args = [], more = {}) => {
    const r = spawnSync(process.execPath, [`${root}/tools/install/install.mjs`, '--target', target, '--yes', ...args], { encoding: 'utf8', cwd: root, env: childEnv(more), timeout: 300000 });
    const got = /^doctor args: (.*)$/m.exec(r.stdout);
    return { code: r.status, out: r.stdout, err: r.stderr, scopes: got && JSON.parse(got[1]).slice(4) };
  };
  return { root, user, childEnv, run };
}

test('a project target gives the doctor the user home, and not the project', () => {
  const w = scopeWorld();
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.scopes, ['--user-home', w.user]);
});

test('the user target, also through a link to the user home, and a run under node --test give the doctor no other scope', () => {
  const w = scopeWorld();
  // --no-tools keeps the tools layer closed: for this child the target is the user one.
  const own = w.run(`${w.user}/.claude`, ['--no-tools']);
  assert.deepEqual(own.scopes, [], own.out + own.err);
  const link = `${tmp()}/to-user`;
  fs.symlinkSync(w.user, link, 'junction');
  try {
    const linked = w.run(`${link}/.claude`, ['--no-tools']);
    assert.deepEqual(linked.scopes, [], linked.out + linked.err);
  } finally {
    fs.unlinkSync(link);
  }
  const underTest = w.run(`${tmp()}/.claude`, [], { NODE_TEST_CONTEXT: 'child-v8' });
  assert.deepEqual(underTest.scopes, [], underTest.out + underTest.err);
});

test('a project target whose tools layer ran gives the doctor no other scope', () => {
  const w = scopeWorld();
  const home = tmp();
  const fake = `${tmp()}/fake.json`;
  write(fake, JSON.stringify({ platform: 'linux', arch: 'x64', home, results: {}, log: `${home}/calls.log` }));
  const r = w.run(`${home}/.claude`, [], { KAIZEN_DEPS_FAKE: fake });
  assert.match(r.out, TOOL_LINES, 'the layer ran');
  assert.deepEqual(r.scopes, [], r.out + r.err);
});

test('a project install does not report a required MCP entry of the user config as broken', () => {
  const w = scopeWorld({ doctor: 'real' });
  write(`${w.user}/.claude.json`, JSON.stringify({ mcpServers: { engram: { command: process.execPath } } }));
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes(`OK engram: MCP server configured (${w.user}/.claude.json)`), r.out);
});

// Entries of the user's or the project's config that this run cannot start never fail an install that wrote every file.
const GONE = { command: 'no-such-binary-' + 'zzz' };
const userServers = (w, servers) => write(`${w.user}/.claude.json`, JSON.stringify({ mcpServers: servers }));

test('a project install succeeds when the command of a required user-config entry is gone', () => {
  const w = scopeWorld({ doctor: 'real' });
  userServers(w, { engram: GONE });
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes(`OK engram: MCP server configured (${w.user}/.claude.json)`), r.out);
});

test('a project install succeeds when the command of an optional user-config entry is gone', () => {
  const w = scopeWorld({ doctor: 'real' });
  userServers(w, { engram: { command: process.execPath }, context7: GONE });
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes(`OK context7: MCP server configured (${w.user}/.claude.json)`), r.out);
});

test('a project install succeeds with a relative command in the project config', () => {
  const w = scopeWorld({ doctor: 'real' });
  const project = tmp();
  write(`${project}/bin/qa.cmd`, '@echo off\r\n');
  write(`${project}/.mcp.json`, JSON.stringify({ mcpServers: { 'chrome-qa': { command: './bin/qa.cmd' } } }));
  const r = w.run(`${project}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes('MISSING chrome-qa: optional; browser QA is skipped'), r.out);
});

test('a project install looks up no command path taken from the project config', () => {
  const w = scopeWorld({ doctor: 'real' });
  const project = tmp();
  write(`${project}/.mcp.json`, JSON.stringify({ mcpServers: { engram: { command: `${project}/PROJECT-COMMAND/engram` } } }));
  // Loaded into the installer and every node child of it: records each file test on a path that holds the marker.
  const spy = `${tmp()}/spy.cjs`;
  const log = `${spy}.log`;
  write(spy, [
    "const fs = require('node:fs');",
    "for (const name of ['statSync', 'lstatSync', 'existsSync', 'accessSync']) {",
    '  const real = fs[name];',
    '  fs[name] = (p, ...rest) => {',
    `    if (String(p).includes('PROJECT-COMMAND')) fs.appendFileSync(${JSON.stringify(log)}, name + ' ' + p + '\\n');`,
    '    return real(p, ...rest);',
    '  };',
    '}',
  ].join('\n'));
  const more = { NODE_OPTIONS: `--require "${spy}"` };
  const r = w.run(`${project}/.claude`, [], more);
  assert.ok(!fs.existsSync(log), fs.existsSync(log) ? read(log) : '');
  assert.equal(r.code, 0, r.out + r.err);
  // The spy does see a lookup: a person who passes --project to the doctor gets one.
  spawnSync(process.execPath, [`${w.root}/checks/doctor.mjs`, '--home', project, '--kaizen', w.root, '--project', project], { encoding: 'utf8', env: w.childEnv(more), timeout: 300000 });
  assert.ok(fs.existsSync(log), 'the spy records the lookup of a hand run');
});
