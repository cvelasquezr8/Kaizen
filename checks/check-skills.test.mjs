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
const DC_SKILL_SHA256 = '067e3f4908729a3e92ee03087b6d58e5b9cb40b3ff6e4d490168c3752731c3b9';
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

// A scratch root whose skills are generated: one folder per description (s1, s2, ...), each a minimal valid SKILL.md.
function descRoot(descs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-desc-')).replace(/\\/g, '/');
  scratch.push(root);
  for (const d of ['method', 'templates', 'catalog']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  descs.forEach((desc, i) => {
    const dir = `${root}/skills/s${i + 1}`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/SKILL.md`, `---\nname: s${i + 1}\ndescription: "${desc}"\n---\n\n# s${i + 1}\n`.replace(/\n/g, '\r\n'));
  });
  return root;
}
const bytesOf = (s) => Buffer.byteLength(s, 'utf8');

test('a description of exactly 512 bytes passes the per-skill description cap', () => {
  const r = check(descRoot(['a'.repeat(512)]), 's1');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 512 bytes$/m);
});

test('a description of 513 bytes fails the per-skill description cap', () => {
  const r = check(descRoot(['a'.repeat(513)]), 's1');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL s1 \| description <= 512 bytes \| 513 bytes$/m);
  assert.match(r.out, /^PASS s1 \| description non-empty and <= 1024 chars/m);
});

test('the per-skill description cap counts bytes, not characters', () => {
  const inside = 'a'.repeat(510) + 'é'; // 511 chars, 512 bytes
  assert.equal(bytesOf(inside), 512);
  const ok = check(descRoot([inside]), 's1');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /^PASS s1 \| description <= 512 bytes \| 512 bytes$/m);
  const over = 'a'.repeat(511) + 'é'; // 512 chars, 513 bytes
  assert.equal(bytesOf(over), 513);
  const bad = check(descRoot([over]), 's1');
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /^FAIL s1 \| description <= 512 bytes \| 513 bytes$/m);
});

test('the total description cap passes at exactly 5120 bytes', () => {
  const r = check(descRoot(Array(10).fill('a'.repeat(512))), 's1');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS skills \| total description bytes <= 5120 \| 5120 bytes over 10 skills$/m);
});

test('the total description cap fails over 5120 bytes while every single description is under its cap', () => {
  const r = check(descRoot(Array(11).fill('a'.repeat(500))), 's1');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 500 bytes$/m);
  assert.match(r.out, /^FAIL skills \| total description bytes <= 5120 \| 5500 bytes over 11 skills$/m);
  assert.match(r.out, /^SKILLS FAIL \(skills\)$/m);
});

test('the total description cap sums every skill folder, not only the ones named on the command line', () => {
  const r = check(descRoot(Array(11).fill('a'.repeat(500))), 's2');
  assert.match(r.out, /^FAIL skills \| total description bytes <= 5120 \| 5500 bytes over 11 skills$/m);
  assert.doesNotMatch(r.out, /^(PASS|FAIL) s1 /m);
});

test('the total description cap skips a mod folder that has no SKILL.md', () => {
  const root = descRoot(['a'.repeat(100)]);
  fs.mkdirSync(`${root}/skills/sample-mod/.claude-plugin`, { recursive: true });
  fs.writeFileSync(`${root}/skills/sample-mod/.claude-plugin/plugin.json`, '{ "name": "sample-mod" }\r\n');
  const r = check(root, 's1');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS skills \| total description bytes <= 5120 \| 100 bytes over 1 skills$/m);
});

test('this repo stays under both description caps', () => {
  const r = check(REPO, 'tdd');
  assert.match(r.out, /^PASS tdd \| description <= 512 bytes \| \d+ bytes$/m);
  assert.match(r.out, /^PASS skills \| total description bytes <= 5120 \| \d+ bytes over \d+ skills$/m);
});

// ---- default run, block scalars and linked skill folders ----
// A scratch copy of the whole method tree and every skill, so the no-argument run has all its expected folders.
function repoCopy() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-copy-')).replace(/\\/g, '/');
  scratch.push(root);
  for (const d of ['method', 'templates', 'catalog', 'skills']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  return root;
}
function checkAll(root) {
  const r = spawnSync(process.execPath, [`${REPO}/checks/check-skills.mjs`], { encoding: 'utf8', env: { ...process.env, KAIZEN_ROOT: root, KAIZEN_ALLOW_NO_PRIVATE_TERMS: '1' } });
  return { code: r.status, out: r.stdout };
}
const skillFolders = (root) => fs.readdirSync(`${root}/skills`, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(`${root}/skills/${e.name}/SKILL.md`)).map((e) => e.name);

test('the default run checks a skill folder that is not in the built-in list', () => {
  const root = repoCopy();
  // Shrink every description so the total stays under its cap while the new skill is over the per-skill cap.
  for (const name of skillFolders(root)) {
    const file = `${root}/skills/${name}/SKILL.md`;
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^description: .*$/m, 'description: short'));
  }
  fs.mkdirSync(`${root}/skills/zz-new`);
  fs.writeFileSync(`${root}/skills/zz-new/SKILL.md`, `---\nname: zz-new\ndescription: "${'a'.repeat(513)}"\n---\n\n# zz-new\n`.replace(/\n/g, '\r\n'));
  const r = checkAll(root);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL zz-new \| description <= 512 bytes \| 513 bytes$/m);
  assert.match(r.out, /^PASS skills \| total description bytes <= 5120 \|/m);
});

test('the default run on this repo prints the per-skill description cap for every skill folder', () => {
  const r = checkAll(REPO);
  for (const name of skillFolders(REPO)) {
    assert.match(r.out, new RegExp(`^PASS ${name} \\| description <= 512 bytes \\| \\d+ bytes$`, 'm'), name);
  }
  assert.match(r.out, /^PASS task-rollover \| description <= 512 bytes/m);
});

// A scratch root with one skill whose frontmatter is written by hand (LF in `front` becomes CRLF).
function rawRoot(front) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-raw-')).replace(/\\/g, '/');
  scratch.push(root);
  for (const d of ['method', 'templates', 'catalog']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  fs.mkdirSync(`${root}/skills/s1`, { recursive: true });
  fs.writeFileSync(`${root}/skills/s1/SKILL.md`, `---\nname: s1\n${front}---\n\n# s1\n`.replace(/\n/g, '\r\n'));
  return root;
}
const LINE = 'a'.repeat(256);

test('a literal block scalar description counts its lines after a blank line', () => {
  const r = check(rawRoot(`description: |-\n  ${LINE}\n\n  ${LINE}\n`), 's1');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL s1 \| description <= 512 bytes \| 514 bytes$/m); // 256 + newline + blank line + newline + 256
  assert.match(r.out, /^PASS s1 \| frontmatter is valid strict YAML/m);
});

test('a folded block scalar description counts its lines after a blank line', () => {
  const r = check(rawRoot(`description: >-\n  ${LINE}\n\n  ${LINE}\n`), 's1');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL s1 \| description <= 512 bytes \| 513 bytes$/m); // 256 + one newline for the blank line + 256
});

test('a block scalar description ends at the next key and clips its trailing blank lines', () => {
  const r = check(rawRoot(`description: |\n  ${'a'.repeat(100)}\n\n\nlicense: MIT\n`), 's1');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 101 bytes$/m); // clip chomping: 100 + the final newline
});

test('the total description cap counts a skill folder that is a link to a skill folder', (t) => {
  const root = descRoot(Array(10).fill('a'.repeat(500)));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-linked-')).replace(/\\/g, '/');
  scratch.push(outside);
  fs.writeFileSync(`${outside}/SKILL.md`, `---\nname: linked\ndescription: "${'b'.repeat(512)}"\n---\n\n# linked\n`.replace(/\n/g, '\r\n'));
  try { fs.symlinkSync(outside, `${root}/skills/linked`, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (e) { return t.skip(`cannot create a link here: ${e.code}`); }
  const r = check(root, 's1');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL skills \| total description bytes <= 5120 \| 5512 bytes over 11 skills$/m);
});

test('the default run does not crash on a skill folder named like an inherited object property', () => {
  const root = repoCopy();
  fs.mkdirSync(`${root}/skills/constructor`);
  fs.writeFileSync(`${root}/skills/constructor/SKILL.md`, `---\nname: constructor\ndescription: short\n---\n\n# constructor\n`.replace(/\n/g, '\r\n'));
  const r = spawnSync(process.execPath, [`${REPO}/checks/check-skills.mjs`], { encoding: 'utf8', env: { ...process.env, KAIZEN_ROOT: root, KAIZEN_ALLOW_NO_PRIVATE_TERMS: '1' } });
  assert.doesNotMatch(r.stderr, /TypeError/);
  assert.match(r.stdout, /^PASS skills \| total description bytes <= 5120 \|/m);
  assert.match(r.stdout, /^PASS constructor \| description <= 512 bytes \| 5 bytes$/m);
});

test('a double-quoted description decodes the YAML newline escape before counting bytes', () => {
  const r = check(descRoot(['a'.repeat(510) + '\\nb']), 's1');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 512 bytes$/m);
});

test('a double-quoted description decodes a unicode escape to its UTF-8 bytes', () => {
  const ok = check(descRoot(['a'.repeat(510) + '\\u00e9']), 's1');
  assert.match(ok.out, /^PASS s1 \| description <= 512 bytes \| 512 bytes$/m); // e-acute is 2 bytes
  const bad = check(descRoot(['a'.repeat(511) + '\\u00e9']), 's1');
  assert.match(bad.out, /^FAIL s1 \| description <= 512 bytes \| 513 bytes$/m);
});

test('a double-quoted description decodes hex escapes, a backslash and leaves an unknown escape as written', () => {
  const r = check(descRoot(['\\x41\\U0001F600\\\\\\q']), 's1'); // A + 4-byte emoji + backslash + backslash-q (1 + 4 + 1 + 2)
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 8 bytes$/m);
});

test('a literal block scalar keeps the extra indentation of a more-indented line', () => {
  const r = check(rawRoot(`description: |-\n  ${'a'.repeat(255)}\n    ${LINE}\n`), 's1');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL s1 \| description <= 512 bytes \| 514 bytes$/m); // 255 + newline + 2 spaces + 256
});

test('a literal block scalar with keep chomping counts every trailing blank line', () => {
  const r = check(rawRoot(`description: |+\n  ${'a'.repeat(100)}\n\n\nlicense: MIT\n`), 's1');
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 103 bytes$/m); // 100 + the final newline + two blank lines
});

test('a literal block scalar with strip chomping has no trailing newline', () => {
  const r = check(rawRoot(`description: |-\n  ${'a'.repeat(100)}\n\n\nlicense: MIT\n`), 's1');
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 100 bytes$/m);
});

test('a folded block scalar with clip chomping keeps one trailing newline', () => {
  const r = check(rawRoot(`description: >\n  ${'a'.repeat(50)}\n  ${'b'.repeat(50)}\n\n\nlicense: MIT\n`), 's1');
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 102 bytes$/m); // 50 + space + 50 + newline
});

test('a folded block scalar keeps the newlines around a more-indented line', () => {
  const r = check(rawRoot(`description: >-\n  ${'a'.repeat(50)}\n    ${'b'.repeat(50)}\n  ${'c'.repeat(50)}\n`), 's1');
  assert.match(r.out, /^PASS s1 \| description <= 512 bytes \| 154 bytes$/m); // 50 + newline + 2 spaces + 50 + newline + 50
});
