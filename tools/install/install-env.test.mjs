// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers older Kaizen copies and KAIZEN_ROOT in the settings env.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha, read, write, fakeRoot, sharedRoot, profile, stamp, snap, ownedFiles, SETTINGS, settingsText, yes, manifestOf, uninstallYes, settingsOf, makeStep, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);
const step = makeStep((url) => import(url));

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
  const root = sharedRoot({ doctor: 'real' });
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
    const root = sharedRoot();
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
  const root = sharedRoot();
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
  const first = sharedRoot();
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
  const root = sharedRoot();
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
  const root = sharedRoot();
  const { target } = profile();
  assert.equal((await step(root, yes(target), 0)).code, 0);
  const data = { 'kaizen/logs/runs.jsonl': '{"run":1}\r\n{"run":2}\r\n', 'kaizen/logs/nested/guards.jsonl': '{"verdict":"deny"}\n', 'kaizen/state/guards-s1.json': '{"count":3}' };
  for (const [rel, text] of Object.entries(data)) write(`${target}/${rel}`, text);
  const u = await step(root, uninstallYes(target), 5);
  assert.equal(u.code, 0, u.out + u.err);
  for (const [rel, text] of Object.entries(data)) assert.equal(fs.readFileSync(`${target}/${rel}`, 'latin1'), text, rel);
  assert.ok(!fs.existsSync(`${target}/kaizen/manifest.json`));
});
