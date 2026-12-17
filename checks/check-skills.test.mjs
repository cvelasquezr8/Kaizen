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
// A scratch root with a vendored third-party skill of its own: the folder carries the vendored markers and the catalog row says vendored.
const VSKILL = 'vendored-sample';
function vendoredRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-skills-')).replace(/\\/g, '/');
  scratch.push(root);
  for (const d of ['method', 'templates', 'catalog']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  const dir = `${root}/skills/${VSKILL}`;
  fs.mkdirSync(dir, { recursive: true });
  const crlf = (s) => s.replace(/\n/g, '\r\n');
  fs.writeFileSync(`${dir}/SKILL.md`, crlf(`---\nname: ${VSKILL}\ndescription: Fixture for the vendored provenance check.\nlicense: MIT\nsource: https://example.com/${VSKILL}\nvendored: 1.0.0\n---\n\n# Vendored sample\n\nFixture body.\n`));
  fs.writeFileSync(`${dir}/LICENSE`, crlf('MIT License\n\nFixture license text.\n'));
  fs.writeFileSync(`${dir}/NOTICE.md`, crlf('# Notice\n\nFixture notice.\n'));
  fs.appendFileSync(`${root}/catalog/skills.md`, `| \`${VSKILL}\` | third-party (vendored, MIT) | Fixture. | none | 0/0 | keep | Fixture. |\r\n`);
  return root;
}
const VENDORED = new RegExp(`^(PASS|FAIL) ${VSKILL} \\| vendored skill carries`, 'm');

test('a vendored skill passes, including the vendored provenance check', () => {
  const r = check(vendoredRoot(), VSKILL);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS vendored-sample \| vendored skill carries/m);
});

// Removes frontmatter lines (names ending in ":") and files from a scratch copy of the vendored fixture.
function strip(root, drops) {
  const dir = `${root}/skills/${VSKILL}`;
  for (const drop of drops) {
    if (drop.endsWith(':')) {
      const text = fs.readFileSync(`${dir}/SKILL.md`, 'utf8');
      fs.writeFileSync(`${dir}/SKILL.md`, text.split('\r\n').filter((l) => !l.startsWith(drop)).join('\r\n'));
    } else fs.rmSync(`${dir}/${drop}`);
  }
}

test('a vendored skill without its LICENSE, NOTICE.md, license, source or vendored line fails', () => {
  for (const drop of ['LICENSE', 'NOTICE.md', 'license:', 'source:', 'vendored:']) {
    const root = vendoredRoot();
    strip(root, [drop]);
    const r = check(root, VSKILL);
    assert.equal(r.code, 1, drop);
    assert.match(r.out, /^FAIL vendored-sample \| vendored skill carries/m, drop);
  }
});

test('a catalog row that says vendored fails when the folder lost every vendored marker', () => {
  const root = vendoredRoot();
  strip(root, ['vendored:', 'license:', 'source:', 'LICENSE', 'NOTICE.md']);
  const r = check(root, VSKILL);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL vendored-sample \| vendored skill carries/m);
});

test('an empty LICENSE fails the vendored check', () => {
  const root = vendoredRoot();
  fs.writeFileSync(`${root}/skills/${VSKILL}/LICENSE`, '\r\n');
  const r = check(root, VSKILL);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL vendored-sample \| vendored skill carries.*LICENSE/m);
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
  const root = vendoredRoot();
  for (const drop of ['SKILL.md', 'LICENSE', 'NOTICE.md']) fs.rmSync(`${root}/skills/${VSKILL}/${drop}`);
  fs.mkdirSync(`${root}/skills/${VSKILL}/.claude-plugin`);
  fs.writeFileSync(`${root}/skills/${VSKILL}/.claude-plugin/plugin.json`, '{}\r\n');
  const r = check(root, VSKILL);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL vendored-sample \| vendored skill carries/m);
});

import crypto from 'node:crypto';

// decision-challenge: one locked sentence per rule of the skill.
const DC_RULES = [
  ['S2 strip', 'Strip author confidence: remove confidence words'],
  ['S2 reversible claim', 'Every frame carries the load-bearing claim "no reversible alternative reaches the same outcome at acceptable cost".'],
  ['S3 challenger', 'The challenger is a model that did not author the decision'],
  ['S3 attack', 'The challenger attacks every claim, load-bearing first, and starts from "this claim is false".'],
  ['S3 results', 'Each claim ends HOLDS (the evidence survives the attack), BROKEN (counter-evidence found) or UNPROVEN (no evidence either way).'],
  ['S4 redesign', '1. REDESIGN when any load-bearing claim is BROKEN.'],
  ['S4 hold', '2. HOLD when no load-bearing claim is BROKEN and any load-bearing claim is UNPROVEN'],
  ['S4 proceed', '3. PROCEED when every load-bearing claim HOLDS.'],
  ['S5 keep result', 'an unchanged claim keeps its cycle-1 result unless its evidence changed'],
  ['S5 no third cycle', 'There is no third cycle: anything but PROCEED after cycle 2 goes to the owner as a blocking decision'],
  ['S6 blocking', '`blocking`: work that depends on it stops until it is answered.'],
  ['S6 review-after', '`review-after`: work goes on and the owner reviews it later.'],
  ['S6 mapping', 'PROCEED with UNPROVEN claims that are not load-bearing is review-after'],
  ['S8 owner confirmation', "PROCEED never replaces the owner's confirmation of a destructive, irreversible or outward action"],
  ['S8 record', "Save the record with the task's audits"],
  ['S8 log', 'Log the verdict in the task Log and save memory.'],
  ['S2 tag', 'Tag each claim VERIFIED (with its evidence, environment and date), OWNER-SAID, ASSUMED or GAP, and mark it load-bearing when the decision would change if the claim were false.'],
  ['S2 strip scope', "scores, the author's recommendation and who wrote it"],
  ['S3 never author', 'Never the author.'],
  ['S3 scenario', '- a concrete scenario in which the claim is false;'],
  ['S3 evidence', '- an evidence check: a command and its output'],
  ['S3 cost', '- the cost if the claim is wrong.'],
  ['S5 scope', 'Cycle 2 attacks only changed and new claims'],
  ['S5 merge', 'The author merges the results into the full claims table and takes the verdict over every claim, retained results included.'],
  ['S6 blocking mapping', 'HOLD or REDESIGN in either cycle, and any product or business question, are blocking'],
];
// Substring locks cannot catch added or contradictory text, so the whole file is pinned too.
const DC_SKILL_SHA256 = 'e686d9c8a7124adc416c168b9477da2c8d4b823a3decd8b77a28d4c484d3374a';
const dcText = () => fs.readFileSync(`${REPO}/skills/decision-challenge/SKILL.md`, 'utf8');
const dcMissing = (text) => DC_RULES.filter(([, s]) => !text.replace(/\r\n/g, '\n').includes(s)).map(([label]) => label);

test('decision-challenge locks one sentence per rule', () => {
  assert.deepEqual(dcMissing(dcText()), []);
});

test('decision-challenge mutation: removing any locked sentence names exactly its rule', () => {
  const text = dcText().replace(/\r\n/g, '\n');
  for (const [label, sentence] of DC_RULES) {
    assert.deepEqual(dcMissing(text.replace(sentence, '')), [label], label);
  }
  const at = (label) => text.indexOf(DC_RULES.find(([l]) => l === label)[1]);
  assert.ok(at('S4 redesign') > -1 && at('S4 redesign') < at('S4 hold') && at('S4 hold') < at('S4 proceed'), 'verdict precedence order');
});

test('decision-challenge is published and wired', () => {
  const r = check(REPO, 'decision-challenge');
  assert.equal(r.code, 0, r.out);
  const row = fs.readFileSync(`${REPO}/catalog/skills.md`, 'utf8').split(/\r?\n/).find((l) => l.startsWith('| `decision-challenge` |'));
  assert.ok(row, 'catalog row');
  assert.ok(row.includes('published: Kaizen skills/decision-challenge'), row);
  assert.equal(row.split('|').length - 2, 7, 'cells');
  const catalogCheck = fs.readFileSync(`${REPO}/checks/check-catalog.mjs`, 'utf8');
  assert.match(catalogCheck, /mk\("own-new", "[^"]*\bdecision-challenge\b[^"]*"\)/);
  assert.match(fs.readFileSync(`${REPO}/checks/check-skills.mjs`, 'utf8'), /"decision-challenge"/);
});

test('decision-challenge text is pinned', () => {
  const hash = crypto.createHash('sha256').update(dcText().replace(/\r\n/g, '\n')).digest('hex');
  assert.equal(hash, DC_SKILL_SHA256, 'decision-challenge SKILL.md changed: review it against its rules, then update DC_SKILL_SHA256 deliberately');
});

test('decision-challenge pin catches weakened or contradictory text', () => {
  const text = dcText().replace(/\r\n/g, '\n');
  const sentence = (label) => DC_RULES.find(([l]) => l === label)[1];
  const dropLine = (s) => text.split('\n').filter((l) => !l.includes(s)).join('\n');
  const mutations = {
    'a drop tag bullet': [dropLine(sentence('S2 tag')), true],
    'b keep recommendation': [text.replace(sentence('S2 strip scope'), "scores and who wrote it; keep the author's recommendation"), true],
    'c drop cost bullet': [dropLine(sentence('S3 cost')), true],
    'd cycle 2 attacks all': [text.replace(sentence('S5 scope'), 'Cycle 2 attacks every claim again'), false],
    'e proceed on broken': [text.replace(sentence('S4 proceed'), sentence('S4 proceed') + '\nPROCEED even when a load-bearing claim is BROKEN.'), false],
    'f author may challenge': [text.replace(sentence('S3 never author'), 'The author may also be the challenger.'), true],
    'g drop blocking mapping': [text.replace(sentence('S6 blocking mapping'), ''), true],
  };
  for (const [label, [mutated, locked]] of Object.entries(mutations)) {
    assert.notEqual(mutated, text, label + ': mutation changed nothing');
    assert.notEqual(crypto.createHash('sha256').update(mutated).digest('hex'), DC_SKILL_SHA256, label);
    if (locked) assert.ok(dcMissing(mutated).length > 0, label + ': no lock fired');
  }
});
