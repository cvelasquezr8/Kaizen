// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers the overlay the last
// install recorded (a run with no --overlay uses it) and --no-overlay, which forgets it without taking anything out.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { S, tmp, sha, read, write, fakeRoot, sharedRoot, profile, cli, snap, without, yes, manifestOf, settingsOf, settingsText, fragment, stamp, OWNER, atHome, overlay, withOverlay, uninstallYes, makeStep, registerCleanup } from './install-fixture.mjs';

// A run that lost its --target must land in a scratch folder too.
const scratchHome = tmp();
atHome(scratchHome);

registerCleanup(after);
const step = makeStep((url) => import(url));

const fwd = (p) => path.resolve(p).replace(/\\/g, '/');
const remembered = (dir) => `overlay ${fwd(dir)} (remembered from the last install; --no-overlay leaves it out)`;
const unusable = (dir, why) => `remembered overlay ${fwd(dir)} cannot be used (${why}), stopped; pass --overlay <dir> to name the folder, or --no-overlay to install without it`;
const NOT_A_FOLDER = 'must be an existing folder, not a link';
const NESTED = 'must not be the target, contain it or sit inside it';
const kept = (what) => `keep as yours: ${what} (overlay forgotten)`;
const plain = (target) => yes(target);
// The lines only an overlay on record adds; file names such as install-overlay.test.mjs are not among them.
const SAYS_OVERLAY = /^overlay |^keep as yours|remembered/m;
const planOnly = (target, ...more) => ['--target', target, '--plan', ...more];
const forget = (target) => ['--target', target, '--no-overlay', '--yes'];
const lines = (out) => out.split('\n');
const coreFile = (root) => `${root}/CORE.md`;
const addCoreLine = (root) => write(coreFile(root), `${read(coreFile(root))}extra core line\r\n`);

// A home with an overlay install done; `before` puts the owner's earlier files in the target.
async function installed({ root = sharedRoot(), extra = {}, before = {} } = {}) {
  const p = profile();
  atHome(p.home);
  for (const [rel, text] of Object.entries(before)) write(`${p.target}/${rel}`, text);
  const dir = overlay(extra);
  const r = await step(root, withOverlay(p.target, dir), 0);
  assert.equal(r.code, 0, r.out + r.err);
  return { ...p, root, dir };
}

// Runs fn with one fs call failing for the paths `hit` accepts.
async function failing(name, hit, fn) {
  const real = fs[name];
  fs[name] = (p, ...rest) => {
    if (hit(String(p).replace(/\\/g, '/'))) throw Object.assign(new Error(`EACCES: injected ${name}`), { code: 'EACCES' });
    return real(p, ...rest);
  };
  try { return await fn(); } finally { fs[name] = real; }
}

// Every mode of a plain rerun stops with this one message and writes nothing.
// `around` wraps each run, never the snapshots: a fault injected there must not reach them.
async function stopsPlain({ root, home, target }, message, around = (run) => run()) {
  const before = snap(home, true);
  for (const mode of [['--yes'], ['--plan'], []]) {
    const r = await around(() => step(root, ['--target', target, ...mode], 5));
    assert.equal(r.code, 1, `${mode} ${r.out}${r.err}`);
    assert.equal(r.out, message);
    assert.equal(r.err, '');
  }
  assert.deepEqual(snap(home, true), before);
}

// ---- the remembered folder ----
test('[remember] a run with no --overlay names the folder first and then plans what --overlay plans', async () => {
  const c = await installed({ root: fakeRoot() });
  write(`${c.dir}/owner-rules.md`, 'new rules\r\n');
  write(`${c.dir}/RTK.md`, 'new rtk\r\n');
  write(`${c.dir}/output-styles/added.md`, 'added style\r\n');
  addCoreLine(c.root);
  const typed = await step(c.root, planOnly(c.target, '--overlay', c.dir), 5);
  const r = await step(c.root, planOnly(c.target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(lines(r.out)[0], remembered(c.dir));
  assert.equal(r.out, `${remembered(c.dir)}\n${typed.out}`);

  const noFlag = await step(c.root, ['--target', c.target], 5);
  assert.equal(noFlag.code, 2);
  assert.equal(noFlag.out, `${r.out}\nrerun with --yes to apply`);

  const done = await step(c.root, plain(c.target), 5);
  assert.equal(done.code, 0, done.out + done.err);
  assert.equal(lines(done.out)[0], remembered(c.dir));
  assert.ok(read(`${c.target}/CLAUDE.md`).startsWith('new rules\r\n'));
  assert.equal(read(`${c.target}/RTK.md`), 'new rtk\r\n');
  assert.equal(read(`${c.target}/output-styles/added.md`), 'added style\r\n');
  assert.equal(manifestOf(c.target).overlay, fwd(c.dir));
});

test('[remember] a typed --overlay is not announced as remembered and replaces the recorded folder', async () => {
  const c = await installed();
  const other = overlay({ 'owner-rules.md': 'other rules\r\n' });
  const r = await step(c.root, withOverlay(c.target, other), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /remembered/);
  assert.equal(manifestOf(c.target).overlay, fwd(other));
  const again = await step(c.root, planOnly(c.target), 6);
  assert.equal(lines(again.out)[0], remembered(other));
});

test('[remember] a home that never had an overlay plans and installs the same, with and without --no-overlay', async () => {
  const root = fakeRoot();
  const fresh = profile();
  const empty = await step(root, planOnly(fresh.target), 0);
  assert.equal(empty.code, 0, empty.out + empty.err);
  assert.deepEqual(await step(root, planOnly(fresh.target, '--no-overlay'), 0), empty);
  assert.doesNotMatch(empty.out, SAYS_OVERLAY);
  assert.deepEqual(snap(fresh.home), {});

  const a = profile();
  const b = profile();
  const first = await step(root, plain(a.target), 0);
  const second = await step(root, forget(b.target), 0);
  assert.equal(second.code, 0, second.out + second.err);
  assert.equal(second.out.replaceAll(b.home, '<home>'), first.out.replaceAll(a.home, '<home>'));

  addCoreLine(root);
  const upgrade = await step(root, planOnly(a.target), 3);
  assert.deepEqual(await step(root, planOnly(a.target, '--no-overlay'), 3), upgrade);
  assert.doesNotMatch(upgrade.out, SAYS_OVERLAY);
});

test('[remember] a remembered folder that is missing stops before any write and names it and both ways out', async () => {
  const c = await installed({ root: fakeRoot() });
  addCoreLine(c.root);
  fs.rmSync(c.dir, { recursive: true });
  await stopsPlain(c, unusable(c.dir, NOT_A_FOLDER));
});

test('[remember] a remembered folder that is a file or a link stops before any write', async () => {
  const file = await installed();
  fs.rmSync(file.dir, { recursive: true });
  write(file.dir, 'not a folder\r\n');
  await stopsPlain(file, unusable(file.dir, NOT_A_FOLDER));

  const link = await installed();
  const moved = `${tmp()}/moved`;
  fs.renameSync(link.dir, moved);
  fs.symlinkSync(moved, link.dir, 'junction');
  await stopsPlain(link, unusable(link.dir, NOT_A_FOLDER));
});

test('[remember] a remembered folder that is the target, holds it or sits inside it stops before any write', async () => {
  for (const pick of [(c) => c.target, (c) => c.home, (c) => `${c.target}/inner`]) {
    const c = await installed();
    const bad = pick(c);
    write(`${bad}/owner-rules.md`, OWNER);
    write(`${c.target}/kaizen/manifest.json`, JSON.stringify({ ...manifestOf(c.target), overlay: bad }));
    await stopsPlain(c, unusable(bad, NESTED));
  }
});

test('[remember] a remembered folder whose content cannot serve stops before any write, with the reason', async () => {
  const cases = [
    [(dir) => fs.rmSync(`${dir}/owner-rules.md`), 'overlay has no owner-rules.md'],
    [(dir) => fs.symlinkSync(tmp(), `${dir}/output-styles/linked`, 'junction'), 'output-styles/linked is a link'],
    [(dir) => write(`${dir}/settings.json`, '[]'), 'overlay settings.json must be an object whose outputStyle is a non-empty string'],
    [(dir) => write(`${dir}/owner-rules.md`, `${S}\r\nno end\r\n`), 'core markers must be one start line followed by one end line'],
  ];
  for (const [damage, why] of cases) {
    const c = await installed();
    damage(c.dir);
    await stopsPlain(c, unusable(c.dir, why));
  }
});

test('[remember] a failed read of the remembered folder stops before any write and is never read as no overlay', async () => {
  const calls = [['lstatSync', (c, p) => p === fwd(c.dir)], ['readdirSync', (c, p) => p.replace(/\/$/, '') === fwd(c.dir)], ['readFileSync', (c, p) => p === `${fwd(c.dir)}/owner-rules.md`]];
  for (const [name, hit] of calls) {
    const c = await installed();
    await stopsPlain(c, unusable(c.dir, `EACCES: injected ${name}`), (run) => failing(name, (p) => hit(c, p), run));
  }
});

test('[remember] a manifest that cannot be read stops before any write and is never read as no overlay', async () => {
  const c = await installed();
  await stopsPlain(c, 'cannot read kaizen/manifest.json (EACCES), stopped', (run) => failing('readFileSync', (p) => p.endsWith('/kaizen/manifest.json'), run));
});

test('[remember] the tools layer reads deps.local.json of the remembered folder, and a bad one names the folder', async () => {
  const c = await installed({ extra: { 'deps.local.json': JSON.stringify({ skip: ['codex'] }) } });
  const fake = `${tmp()}/fake.json`;
  write(fake, JSON.stringify({ platform: 'win32', arch: 'x64', home: c.home, results: {} }));
  process.env.KAIZEN_DEPS_FAKE = fake;
  // The installer uses the recorded folder only for a target in the home, and the fake layer refuses a fake home that is the
  // home: the layer alone is told another one.
  const homedir = os.homedir;
  os.homedir = () => (new Error().stack.includes('deps.mjs') ? scratchHome : homedir());
  try {
    const typed = await step(c.root, planOnly(c.target, '--overlay', c.dir), 5);
    const r = await step(c.root, planOnly(c.target), 5);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.out, `${remembered(c.dir)}\n${typed.out}`);
    assert.match(r.out, /^install claude-code: /m);
    assert.doesNotMatch(r.out, /^install codex: /m);

    write(`${c.dir}/deps.local.json`, JSON.stringify({ skip: ['engram'] }));
    await stopsPlain(c, unusable(c.dir, 'deps.local.json: a required tool cannot be skipped (engram)'));
  } finally {
    os.homedir = homedir;
    delete process.env.KAIZEN_DEPS_FAKE;
  }
});

test('[remember] an uninstall does not read the overlay', async () => {
  const c = await installed();
  fs.rmSync(c.dir, { recursive: true });
  const r = await step(c.root, uninstallYes(c.target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, SAYS_OVERLAY);
  assert.ok(!fs.existsSync(`${c.target}/CLAUDE.md`) && !fs.existsSync(`${c.target}/RTK.md`));
});

// ---- --no-overlay ----
const STYLED = fragment({ outputStyle: 'Terse', permissions: { deny: ['mcp__browser'] } });
const EARLIER = { 'CLAUDE.md': 'ORIGINAL\r\n', 'RTK.md': 'my own rtk\r\n', 'settings.json': settingsText({ theme: 'dark', permissions: { deny: ['mcp__mine'] } }) };
const PLACED = ['RTK.md', 'output-styles/terse.md', 'output-styles/deep/more.md'];
const KEPT_LINES = [kept('owner text of CLAUDE.md'), ...PLACED.map((rel) => kept(rel)), kept('settings.json outputStyle Terse, deny mcp__browser')];

test('[no-overlay] takes nothing out, says so line by line, and leaves the manifest without the overlay', async () => {
  const c = await installed({ extra: STYLED, before: EARLIER });
  const was = manifestOf(c.target);
  const before = snap(c.target);
  const untouched = snap(c.home, true);

  const p = await step(c.root, planOnly(c.target, '--no-overlay'), 5);
  assert.equal(p.code, 0, p.out + p.err);
  assert.deepEqual(lines(p.out).sort(), [...KEPT_LINES, 'core up to date', 'replace kaizen/manifest.json'].sort());
  assert.deepEqual(snap(c.home, true), untouched);

  const r = await step(c.root, forget(c.target), 5);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(lines(r.out).filter((l) => l.startsWith('keep as yours')).sort(), [...KEPT_LINES].sort());
  assert.deepEqual(without(snap(c.target), 'kaizen/manifest.json'), without(before, 'kaizen/manifest.json'));

  const m = manifestOf(c.target);
  assert.ok(!('overlay' in m) && !('outputStyle' in m));
  assert.deepEqual(m.core, { created: was.core.created, sep: was.core.sep });
  for (const rel of PLACED) assert.ok(rel in was.files && !(rel in m.files), rel);
  assert.ok(was.backups.some((b) => b.path === 'CLAUDE.md') && was.backups.some((b) => b.path === 'RTK.md'));
  assert.deepEqual(m.backups.filter((b) => b.path === 'CLAUDE.md' || b.path === 'RTK.md'), []);
  assert.deepEqual(m.deny, { kaizen: was.deny.kaizen, overlay: [] });
});

test('[no-overlay] no later install and no uninstall removes what the overlay had placed, and no earlier backup goes over it', async () => {
  const c = await installed({ extra: STYLED, before: EARLIER });
  assert.equal((await step(c.root, forget(c.target), 3)).code, 0);

  const quiet = snap(c.home, true);
  const later = await step(c.root, plain(c.target), 6);
  assert.equal(later.code, 0, later.out + later.err);
  assert.doesNotMatch(later.out, /remembered|keep as yours|^(write|replace|backup|remove|set|add) /m);
  assert.deepEqual(snap(c.home, true), quiet);

  const u = await step(c.root, uninstallYes(c.target), 9);
  assert.equal(u.code, 0, u.out + u.err);
  assert.doesNotMatch(u.out, /restore /);
  assert.equal(read(`${c.target}/CLAUDE.md`), OWNER);
  assert.equal(read(`${c.target}/RTK.md`), 'rtk\r\n');
  assert.equal(read(`${c.target}/output-styles/terse.md`), 'terse style\r\n');
  assert.equal(read(`${c.target}/output-styles/deep/more.md`), 'more style\r\n');
  assert.deepEqual(settingsOf(c.target), { theme: 'dark', permissions: { deny: ['mcp__mine', 'mcp__browser'] }, outputStyle: 'Terse' });
});

test('[no-overlay] a later overlay install and its uninstall give back what --no-overlay left, not an older backup', async () => {
  const c = await installed({ extra: STYLED, before: EARLIER });
  assert.equal((await step(c.root, forget(c.target), 3)).code, 0);
  const next = overlay({ 'owner-rules.md': 'next rules\r\n', 'RTK.md': 'next rtk\r\n' });
  assert.equal((await step(c.root, withOverlay(c.target, next), 6)).code, 0);
  const u = await step(c.root, uninstallYes(c.target), 9);
  assert.equal(u.code, 0, u.out + u.err);
  assert.equal(read(`${c.target}/CLAUDE.md`), OWNER);
  assert.equal(read(`${c.target}/RTK.md`), 'rtk\r\n');
});

test('[no-overlay] an edited overlay file and a file an older install copied from the overlay stay as they are', async () => {
  const c = await installed();
  write(`${c.target}/RTK.md`, 'edited by the owner\r\n');
  const about = 'about me from an earlier install\r\n';
  write(`${c.target}/about-me.md`, about);
  const m = manifestOf(c.target);
  m.files['about-me.md'] = sha(Buffer.from(about, 'latin1'));
  write(`${c.target}/kaizen/manifest.json`, JSON.stringify(m, null, 2));

  const r = await step(c.root, forget(c.target), 3);
  assert.equal(r.code, 0, r.out + r.err);
  for (const rel of ['RTK.md', 'about-me.md']) assert.ok(lines(r.out).includes(kept(rel)), r.out);
  assert.doesNotMatch(r.out, /^(remove|keep owner-edited) /m);
  assert.equal(read(`${c.target}/RTK.md`), 'edited by the owner\r\n');
  assert.equal(read(`${c.target}/about-me.md`), about);
  assert.ok(!('about-me.md' in manifestOf(c.target).files));
});

test('[no-overlay] an overlay file the owner already deleted gets no line, and uninstall still restores his earlier one', async () => {
  // Without a style file at the top of output-styles/ the overlay names no style, so it places nothing in settings.json.
  const c = await installed({ extra: { 'output-styles/terse.md': null }, before: { 'RTK.md': 'my own rtk\r\n' } });
  fs.rmSync(`${c.target}/RTK.md`);
  const r = await step(c.root, forget(c.target), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!lines(r.out).includes(kept('RTK.md')), r.out);
  assert.doesNotMatch(r.out, /settings\.json outputStyle|settings\.json deny/);
  assert.ok(!('RTK.md' in manifestOf(c.target).files));
  assert.equal((await step(c.root, uninstallYes(c.target), 6)).code, 0);
  assert.equal(read(`${c.target}/RTK.md`), 'my own rtk\r\n');
});

test('[no-overlay] a changed core block is refreshed as in a plain install and the owner text stays', async () => {
  const c = await installed({ root: fakeRoot() });
  addCoreLine(c.root);
  const r = await step(c.root, forget(c.target), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^core refreshed$/m);
  assert.match(r.out, /^backup CLAUDE\.md -> /m);
  const claude = read(`${c.target}/CLAUDE.md`);
  assert.ok(claude.startsWith(`${OWNER}\r\n${S}`) && claude.includes('extra core line'));
});

test('[no-overlay] a CLAUDE.md that lost its block or was deleted gets the block of a plain install', async () => {
  const cut = await installed({ before: { 'CLAUDE.md': 'ORIGINAL\r\n' } });
  write(`${cut.target}/CLAUDE.md`, 'only mine\r\n');
  const r = await step(cut.root, forget(cut.target), 3);
  assert.match(r.out, /^core appended$/m);
  assert.deepEqual(manifestOf(cut.target).core, { created: false, sep: '\r\n' });
  assert.equal((await step(cut.root, uninstallYes(cut.target), 6)).code, 0);
  assert.equal(read(`${cut.target}/CLAUDE.md`), 'only mine\r\n');

  const gone = await installed({ before: { 'CLAUDE.md': 'ORIGINAL\r\n' } });
  fs.rmSync(`${gone.target}/CLAUDE.md`);
  const g = await step(gone.root, forget(gone.target), 3);
  assert.equal(g.code, 0, g.out + g.err);
  assert.doesNotMatch(g.out, /owner text of CLAUDE\.md/);
  assert.deepEqual(manifestOf(gone.target).core, { created: true, sep: '' });
  assert.deepEqual(manifestOf(gone.target).backups.filter((b) => b.path === 'CLAUDE.md'), []);
  assert.equal((await step(gone.root, uninstallYes(gone.target), 6)).code, 0);
  assert.ok(!fs.existsSync(`${gone.target}/CLAUDE.md`));
});

test('[no-overlay] a remembered folder that is missing is not read', async () => {
  const c = await installed();
  fs.rmSync(c.dir, { recursive: true });
  const r = await step(c.root, forget(c.target), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!('overlay' in manifestOf(c.target)));
});

test('[no-overlay] with --overlay or --uninstall it is a usage error with no write', () => {
  const root = sharedRoot();
  const { home, target } = profile();
  const dir = overlay();
  for (const extra of [['--overlay', dir, '--no-overlay'], ['--no-overlay', '--overlay', dir], ['--uninstall', '--no-overlay']]) {
    for (const mode of ['--yes', '--plan']) {
      const r = cli(root, ['--target', target, mode, ...extra]);
      assert.equal(r.code, 2, extra.join(' '));
      assert.match(r.err, /^usage: node tools\/install\/install\.mjs .*\[--overlay <dir> \| --no-overlay\]/);
      assert.equal(r.out, '');
    }
  }
  assert.deepEqual(snap(home), {});
});

// ---- where a recorded folder is used by itself ----
const UNASKED = 'the manifest of this target records an overlay folder, and a recorded folder is used by itself only for a target directly in the user home, stopped; pass --overlay <dir> to name the folder, or --no-overlay to install without it';
const slashes = (p) => String(p).replace(/\\/g, '/');

// Runs fn with every file system call under `prefix` handed to `instead`; no such call reaches the system unless it does.
async function intercepting(prefix, instead, fn) {
  const names = ['lstatSync', 'statSync', 'existsSync', 'readdirSync', 'readFileSync', 'realpathSync'];
  const real = Object.fromEntries(names.map((n) => [n, fs[n]]));
  for (const n of names) fs[n] = (p, ...rest) => (slashes(p).startsWith(prefix) ? instead(real[n], n, slashes(p), rest) : real[n](p, ...rest));
  try { return await fn(); } finally { Object.assign(fs, real); }
}

test('[remember] a target that does not lie in the user home stops on a recorded folder and never looks at it', async () => {
  const root = sharedRoot();
  const { home } = profile();
  atHome(home);
  const project = `${home}/project/.claude`;
  const dir = overlay();
  assert.equal((await step(root, withOverlay(project, dir), 0)).code, 0);
  for (const recorded of [fwd(dir), '//server.invalid/share/ov', 'victim-folder', '']) {
    write(`${project}/kaizen/manifest.json`, JSON.stringify({ ...manifestOf(project), overlay: recorded }));
    const before = snap(home, true);
    const seen = [];
    const look = (real, name, p) => { seen.push(`${name} ${p}`); if (name === 'existsSync') return false; throw Object.assign(new Error('not looked at'), { code: 'ENOENT' }); };
    for (const mode of [['--yes'], ['--plan'], []]) {
      const r = await intercepting(recorded ? slashes(path.resolve(recorded)) : '\0', look, () => step(root, ['--target', project, ...mode], 5));
      assert.equal(r.code, 1, `${recorded} ${mode}: ${r.out}${r.err}`);
      assert.equal(r.out, UNASKED);
      assert.equal(r.err, '');
    }
    assert.deepEqual(seen, [], recorded);
    assert.deepEqual(snap(home, true), before);
  }
  write(`${project}/kaizen/manifest.json`, JSON.stringify({ ...manifestOf(project), overlay: fwd(dir) }));
  const typed = await step(root, ['--target', project, '--overlay', dir, '--plan'], 5);
  assert.equal(typed.code, 0, typed.out + typed.err);
  const gone = await step(root, ['--target', project, '--no-overlay', '--yes'], 6);
  assert.equal(gone.code, 0, gone.out + gone.err);
  assert.ok(!('overlay' in manifestOf(project)));
});

test('[remember] a second profile folder directly in the home uses its recorded folder', async () => {
  const root = sharedRoot();
  const { home } = profile();
  atHome(home);
  const worker = `${home}/.claude-worker`;
  const dir = overlay();
  assert.equal((await step(root, withOverlay(worker, dir), 0)).code, 0);
  const r = await step(root, planOnly(worker), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(lines(r.out)[0], remembered(dir));
});

const WINDOWS_PATH = process.platform !== 'win32' && 'a //server/share path is a network path only on Windows: elsewhere it resolves to a local one';
test('[remember] a recorded folder on a network path stays valid for a target in the home', { skip: WINDOWS_PATH }, async () => {
  const c = await installed();
  const unc = '//server.invalid/share/ov';
  write(`${c.target}/kaizen/manifest.json`, JSON.stringify({ ...manifestOf(c.target), overlay: unc }));
  const r = await intercepting(unc, (real, name, p, rest) => real(`${fwd(c.dir)}${p.slice(unc.length)}`, ...rest), () => step(c.root, planOnly(c.target), 3));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(lines(r.out)[0], `overlay ${unc} (remembered from the last install; --no-overlay leaves it out)`);
  assert.match(r.out, /^core up to date$/m);
  assert.doesNotMatch(r.out, /^(write|replace|remove|backup) /m);
});

test('[remember] an empty recorded folder is unusable; --no-overlay and --uninstall still work on it', async () => {
  const empty = async () => {
    const c = await installed({ extra: { 'accounts.json': '[]' } });
    write(`${c.target}/kaizen/manifest.json`, JSON.stringify({ ...manifestOf(c.target), overlay: '' }));
    return c;
  };
  const c = await empty();
  await stopsPlain(c, 'remembered overlay "" cannot be used (the manifest records an empty folder), stopped; pass --overlay <dir> to name the folder, or --no-overlay to install without it');
  const r = await step(c.root, forget(c.target), 6);
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /^remove /m);
  for (const rel of ['RTK.md', 'output-styles/terse.md', 'kaizen/accounts.json']) assert.ok(lines(r.out).includes(kept(rel)), r.out);
  assert.ok(!('overlay' in manifestOf(c.target)));

  const u = await empty();
  const done = await step(u.root, uninstallYes(u.target), 6);
  assert.equal(done.code, 0, done.out + done.err);
  assert.ok(!fs.existsSync(`${u.target}/RTK.md`));
});

// ---- the files of the folder ----
test('[remember] an RTK.md renamed only in letter case stays the same file, and the exact name comes first', async () => {
  const c = await installed();
  fs.renameSync(`${c.dir}/RTK.md`, `${c.dir}/rtk.md`);
  write(`${c.dir}/rtk.md`, 'lower case rtk\r\n');
  const r = await step(c.root, plain(c.target), 3);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(lines(r.out).filter((l) => /rtk\.md/i.test(l) && !l.startsWith('backup ')), ['replace RTK.md']);
  assert.equal(read(`${c.target}/RTK.md`), 'lower case rtk\r\n');
  assert.ok('RTK.md' in manifestOf(c.target).files);

  // Both names at once, as a case-sensitive file system allows: the listing gives the other one first.
  const both = await installed();
  const other = { name: 'rtk.md', isSymbolicLink: () => false, isDirectory: () => false };
  const [readdirSync, readFileSync] = [fs.readdirSync, fs.readFileSync];
  fs.readdirSync = (p, o) => (slashes(p).replace(/\/$/, '') === fwd(both.dir) && o?.withFileTypes ? [other, ...readdirSync(p, o)] : readdirSync(p, o));
  fs.readFileSync = (p, ...rest) => (slashes(p) === `${fwd(both.dir)}/rtk.md` ? Buffer.from('not this one\r\n') : readFileSync(p, ...rest));
  try {
    assert.equal((await step(both.root, plain(both.target), 3)).code, 0);
  } finally { Object.assign(fs, { readdirSync, readFileSync }); }
  assert.equal(manifestOf(both.target).files['RTK.md'], sha(fs.readFileSync(`${both.dir}/RTK.md`)));
});

test('[remember] a file of the remembered folder that cannot be read names the folder and both ways out', async () => {
  for (const rel of ['RTK.md', 'accounts.json', 'output-styles/deep/more.md']) {
    const c = await installed({ extra: { 'accounts.json': '[]' } });
    await stopsPlain(c, unusable(c.dir, 'EACCES: injected readFileSync'), (run) => failing('readFileSync', (p) => p === `${fwd(c.dir)}/${rel}`, run));
  }
});

test('[remember] a settings file that cannot be read says so with its code, not that it is invalid', async () => {
  const c = await installed({ extra: fragment({ outputStyle: 'Terse' }) });
  const theirs = (p) => p === `${fwd(c.dir)}/settings.json`;
  await stopsPlain(c, unusable(c.dir, 'cannot read overlay settings.json (EACCES)'), (run) => failing('readFileSync', theirs, run));
  const typed = await failing('readFileSync', theirs, () => step(c.root, withOverlay(c.target, c.dir), 5));
  assert.equal(typed.code, 1, typed.out + typed.err);
  assert.equal(typed.out, 'cannot read overlay settings.json (EACCES), stopped');
  await stopsPlain(c, 'cannot read settings.json (EACCES), stopped', (run) => failing('readFileSync', (p) => p === `${fwd(c.target)}/settings.json`, run));
});

test('[remember] a file of the profile where the plan needs a folder stops before any write', async () => {
  const c = await installed({ extra: { 'output-styles/terse.md': null, 'output-styles/deep/more.md': null, 'output-styles/a.md': 'style a\r\n' } });
  write(`${c.dir}/owner-rules.md`, 'new rules\r\n');
  fs.rmSync(`${c.dir}/output-styles/a.md`);
  write(`${c.dir}/output-styles/a.md/b.md`, 'style b\r\n');
  await stopsPlain(c, 'output-styles/a.md is a file, so output-styles/a.md/b.md cannot be written, stopped');
});

// ---- where the folder may be ----
const PACKAGED = 'must not sit inside tools/, hooks/, skills/ or agents/ of Kaizen, which every install copies; move the folder out of the checkout';

test('[overlay] a folder inside tools/, hooks/, skills/ or agents/ of Kaizen is refused, typed or remembered', async () => {
  const root = fakeRoot();
  const c = await installed({ root });
  for (const folder of ['tools', 'hooks', 'skills', 'agents']) {
    const dir = `${root}/${folder}/private-ov`;
    write(`${dir}/owner-rules.md`, OWNER);
    const { home, target } = profile();
    for (const typed of [dir, `${root}/${folder}`]) {
      const r = cli(root, ['--target', target, '--overlay', typed, '--plan']);
      assert.equal(r.code, 2, `${typed}: ${r.out}`);
      assert.ok(r.err.includes(`--overlay ${fwd(typed)} ${PACKAGED}`), r.err);
    }
    assert.deepEqual(snap(home), {});
    write(`${c.target}/kaizen/manifest.json`, JSON.stringify({ ...manifestOf(c.target), overlay: dir }));
    atHome(c.home);
    // No --no-overlay here: an install from this checkout copies the folder, with an overlay or without one.
    await stopsPlain(c, `remembered overlay ${fwd(dir)} cannot be used (${PACKAGED}), stopped; then pass --overlay <dir> with its new place`);
  }
  // Elsewhere in the checkout nothing is copied, so a folder there still serves.
  write(`${root}/private-ov/owner-rules.md`, OWNER);
  const { target } = profile();
  const r = await step(root, withOverlay(target, `${root}/private-ov`), 0);
  assert.equal(r.code, 0, r.out + r.err);
});

// ---- one read of each file ----
// Runs fn while every file of `dir` changes right after it is read, as in a folder that is being synchronized.
async function changingOnRead(dir, change, fn) {
  const reads = new Map();
  const [readFileSync, copyFileSync] = [fs.readFileSync, fs.copyFileSync];
  const inside = (p) => slashes(p).startsWith(`${fwd(dir)}/`);
  fs.readFileSync = (p, ...rest) => {
    const bytes = readFileSync(p, ...rest);
    if (inside(p)) {
      reads.set(slashes(p).slice(fwd(dir).length + 1), (reads.get(slashes(p).slice(fwd(dir).length + 1)) ?? 0) + 1);
      change(p);
    }
    return bytes;
  };
  fs.copyFileSync = (from, ...rest) => {
    if (inside(from)) throw new Error(`copied from the folder: ${slashes(from)}`);
    return copyFileSync(from, ...rest);
  };
  try { return { r: await fn(), reads }; } finally { Object.assign(fs, { readFileSync, copyFileSync }); }
}

test('[overlay] each file of the folder is read once, before the first write, so what is recorded is what is written', async () => {
  const next = {
    'owner-rules.md': 'rules two\r\n', 'RTK.md': 'rtk two\r\n', 'accounts.json': '{}',
    'output-styles/terse.md': '---\nname: Second\n---\n', 'output-styles/deep/more.md': 'more two\r\n',
  };
  const copies = { 'RTK.md': 'RTK.md', 'accounts.json': 'kaizen/accounts.json', 'output-styles/terse.md': 'output-styles/terse.md', 'output-styles/deep/more.md': 'output-styles/deep/more.md' };
  const changes = [(p) => fs.writeFileSync(p, 'changed since it was read\r\n'), (p) => fs.rmSync(p)];
  for (const change of changes) {
    for (const typed of [true, false]) {
      const c = await installed({ extra: { 'accounts.json': '[]' } });
      for (const [rel, text] of Object.entries(next)) write(`${c.dir}/${rel}`, text);
      const { r, reads } = await changingOnRead(c.dir, change, () => step(c.root, typed ? withOverlay(c.target, c.dir) : plain(c.target), 3));
      assert.equal(r.code, 0, r.out + r.err);
      assert.deepEqual(Object.fromEntries(reads), Object.fromEntries(Object.keys(next).map((rel) => [rel, 1])));
      for (const [source, rel] of Object.entries(copies)) {
        assert.equal(read(`${c.target}/${rel}`), next[source], rel);
        assert.equal(manifestOf(c.target).files[rel], sha(Buffer.from(next[source], 'latin1')), rel);
      }
      assert.ok(read(`${c.target}/CLAUDE.md`).startsWith('rules two\r\n'));
      assert.equal(settingsOf(c.target).outputStyle, 'Second');
    }
  }
});

test('[overlay] the folder of the owner text backup is checked with the others, before any write', async () => {
  const root = sharedRoot();
  const { home, target } = profile();
  write(`${target}/CLAUDE.md`, 'mine\r\n');
  assert.equal((await step(root, plain(target), 0)).code, 0);
  write(`${target}/kaizen/backups/${stamp(3)}/owner`, 'a file\r\n');
  const before = snap(home, true);
  const r = await step(root, withOverlay(target, overlay()), 3);
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.out, `kaizen/backups/${stamp(3)}/owner is a file, so kaizen/backups/${stamp(3)}/owner/CLAUDE.md cannot be written, stopped`);
  assert.deepEqual(snap(home, true), before);
});
