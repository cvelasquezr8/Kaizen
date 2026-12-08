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
