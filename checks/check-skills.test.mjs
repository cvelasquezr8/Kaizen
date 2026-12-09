// Runs checks/check-skills.mjs on a scratch copy of one skill folder; the repo is never written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// A scratch root holding a copy of one skill folder; KAIZEN_ROOT points the check at it.
function rootWith(skill) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-skills-')).replace(/\\/g, '/');
  scratch.push(root);
  for (const d of ['method', 'templates', 'catalog']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  fs.cpSync(`${REPO}/skills/${skill}`, `${root}/skills/${skill}`, { recursive: true });
  return root;
}
function check(root, skill) {
  const r = spawnSync(process.execPath, [`${REPO}/checks/check-skills.mjs`, skill], { encoding: 'utf8', env: { ...process.env, KAIZEN_ROOT: root, KAIZEN_ALLOW_NO_PRIVATE_TERMS: '1' } });
  return { code: r.status, out: r.stdout };
}
const VENDORED = /^(PASS|FAIL) ponytail \| vendored skill carries/m;

test('the vendored ponytail skill passes, including the vendored provenance check', () => {
  const r = check(REPO, 'ponytail');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS ponytail \| vendored skill carries/m);
});

// Removes frontmatter lines (names ending in ":") and files from a scratch copy of the ponytail skill.
function strip(root, drops) {
  const dir = `${root}/skills/ponytail`;
  for (const drop of drops) {
    if (drop.endsWith(':')) {
      const text = fs.readFileSync(`${dir}/SKILL.md`, 'utf8');
      fs.writeFileSync(`${dir}/SKILL.md`, text.split('\r\n').filter((l) => !l.startsWith(drop)).join('\r\n'));
    } else fs.rmSync(`${dir}/${drop}`);
  }
}

test('a vendored skill without its LICENSE, NOTICE.md, license, source or vendored line fails', () => {
  for (const drop of ['LICENSE', 'NOTICE.md', 'license:', 'source:', 'vendored:']) {
    const root = rootWith('ponytail');
    strip(root, [drop]);
    const r = check(root, 'ponytail');
    assert.equal(r.code, 1, drop);
    assert.match(r.out, /^FAIL ponytail \| vendored skill carries/m, drop);
  }
});

test('a catalog row that says vendored fails when the folder lost every vendored marker', () => {
  const root = rootWith('ponytail');
  strip(root, ['vendored:', 'license:', 'source:', 'LICENSE', 'NOTICE.md']);
  const r = check(root, 'ponytail');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL ponytail \| vendored skill carries/m);
});

test('an empty LICENSE fails the vendored check', () => {
  const root = rootWith('ponytail');
  fs.writeFileSync(`${root}/skills/ponytail/LICENSE`, '\r\n');
  const r = check(root, 'ponytail');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL ponytail \| vendored skill carries.*LICENSE/m);
});

test('a skill that is not vendored gets no vendored provenance check', () => {
  const r = check(rootWith('tdd'), 'tdd');
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, VENDORED);
});

// A scratch root with a mod: a plugin manifest and a hooks module, no SKILL.md. `extra` adds files.
function modRoot(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-mod-')).replace(/\\/g, '/');
  scratch.push(root);
  for (const d of ['method', 'templates', 'catalog']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  const files = { '.claude-plugin/plugin.json': '{ "name": "sample-mod" }', 'hooks/register.ts': 'export const register = () => {};', 'hooks/hooks.json': '{ "modules": ["./register.ts"] }', 'README.md': '# Sample mod', ...extra };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(`${root}/skills/sample-mod/${name}`), { recursive: true });
    fs.writeFileSync(`${root}/skills/sample-mod/${name}`, text.replace(/\n/g, '\r\n') + '\r\n');
  }
  return root;
}

test('a mod (plugin manifest, no SKILL.md) is reported as a mod and passes', () => {
  const r = check(modRoot(), 'sample-mod');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS sample-mod \| mod/m);
  assert.doesNotMatch(r.out, /frontmatter|SKILL\.md <=/);
});

test('a mod still gets the text checks: drive-letter path, internal id and line endings', () => {
  const cases = {
    'drive-letter path': { 'hooks/a.ts': `const root = '${'D'}:/items';` },
    'internal id item NNN': { 'README.md': `see ${'item'} 123 for the plan` },
  };
  for (const [label, extra] of Object.entries(cases)) {
    const r = check(modRoot(extra), 'sample-mod');
    assert.equal(r.code, 1, label);
    assert.match(r.out, /^FAIL sample-mod \| scope scan/m, label);
  }
  const lf = modRoot();
  fs.writeFileSync(`${lf}/skills/sample-mod/hooks/register.ts`, 'export const register = () => {};\n');
  const r = check(lf, 'sample-mod');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL sample-mod \| CRLF only/m);
});

test('a mod holding a private term fails the scope scan', (t) => {
  const termsFile = `${REPO}/checks/private-terms.local.txt`;
  const term = fs.existsSync(termsFile) ? fs.readFileSync(termsFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#')) : undefined;
  if (!term) return t.skip('no private-terms.local.txt on this machine');
  const r = check(modRoot({ 'README.md': `written for ${term}` }), 'sample-mod');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL sample-mod \| scope scan/m);
});

test('a folder with neither SKILL.md nor a plugin manifest still fails', () => {
  const root = modRoot();
  fs.rmSync(`${root}/skills/sample-mod/.claude-plugin`, { recursive: true });
  const r = check(root, 'sample-mod');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL sample-mod \| folder and SKILL\.md exist \| missing SKILL\.md/m);
});

test('the item-tasks mod in this repo passes as a mod', () => {
  const r = check(REPO, 'item-tasks');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS item-tasks \| mod/m);
});

test('a mod still gets the email and link checks', () => {
  const cases = {
    email: [{ 'README.md': `mail ${'someone'}@example.com` }, /^FAIL sample-mod \| scope scan/m],
    'method link': [{ 'README.md': 'Read method/missing-doc.md first' }, /^FAIL sample-mod \| method\/templates\/catalog links exist/m],
    'relative link': [{ 'README.md': '[spec](./missing.md)' }, /^FAIL sample-mod \| relative links inside the skill resolve/m],
  };
  for (const [label, [extra, line]] of Object.entries(cases)) {
    const r = check(modRoot(extra), 'sample-mod');
    assert.equal(r.code, 1, label);
    assert.match(r.out, line, label);
  }
});

test('a mod whose manifest does not parse, or that has no hooks/hooks.json, fails', () => {
  const broken = check(modRoot({ '.claude-plugin/plugin.json': 'not even JSON' }), 'sample-mod');
  assert.equal(broken.code, 1, broken.out);
  assert.match(broken.out, /^FAIL sample-mod \| mod: .*\| .*plugin\.json does not parse/m);

  const root = modRoot();
  fs.rmSync(`${root}/skills/sample-mod/hooks/hooks.json`);
  const r = check(root, 'sample-mod');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL sample-mod \| mod: .*\| hooks\/hooks\.json missing/m);
});

test('a folder listed as vendored still fails its provenance check when a plugin manifest is added', () => {
  const root = rootWith('ponytail');
  for (const drop of ['SKILL.md', 'LICENSE', 'NOTICE.md']) fs.rmSync(`${root}/skills/ponytail/${drop}`);
  fs.mkdirSync(`${root}/skills/ponytail/.claude-plugin`);
  fs.writeFileSync(`${root}/skills/ponytail/.claude-plugin/plugin.json`, '{}\r\n');
  const r = check(root, 'ponytail');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL ponytail \| vendored skill carries/m);
});
