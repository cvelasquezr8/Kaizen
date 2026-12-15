// Runs checks/check-brain-agnostic.mjs on the repo and on scratch roots; the repo is never written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const CHECK = `${REPO}/checks/check-brain-agnostic.mjs`;
const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// A valid method/brain.md: every layout entry, the Change line, the optional-brain phrases, each brain mention with a brain-less path.
const BRAIN = [
  '# Brain method',
  'The brain links the item folder, and is built when the owner asks for it.',
  '',
  '## Docs first',
  '- Change: write to the notes repo.',
  '- Item: brief.md, teach-back.md, inbox/, gaps.md, docs/index.md',
  '- docs/<axis-1>/<axis-2>/technical.md',
  '- docs/<axis-1>/<axis-2>/business.md',
  '',
  '## Graph queries',
  'Answer without a brain, from the item folder.',
  '',
].join('\n');

// A scratch root with a valid method/brain.md plus the given files (a path in `files` replaces the default; null leaves it out).
function root(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-brain-')).replace(/\\/g, '/');
  scratch.push(dir);
  for (const [rel, text] of Object.entries({ 'method/brain.md': BRAIN, ...files })) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(`${dir}/${rel}`), { recursive: true });
    fs.writeFileSync(`${dir}/${rel}`, text);
  }
  return dir;
}
const run = (dir) => {
  const r = spawnSync(process.execPath, [CHECK, dir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const fails = (r) => (r.out.match(/^FAIL /gm) || []).length;
const ok = (r) => { assert.equal(r.code, 0, r.out + r.err); assert.match(r.out, /^BRAIN-AGNOSTIC OK /m); };
const bad = (r, re) => { assert.equal(r.code, 1, r.out + r.err); assert.match(r.out, re); assert.match(r.out, /^BRAIN-AGNOSTIC FAIL /m); assert.equal(r.err, ''); };
const x = (text) => run(root({ 'method/x.md': `# X\n\n${text}\n` }));

test('repo: the repo has a brain-less path for every mention, the layout and the optional brain', () => {
  const r = run(REPO);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /BRAIN-AGNOSTIC OK/);
});

test('fixture: a minimal valid root passes', () => ok(run(root())));

test('fixture: a bare brain mention fails with one FAIL line at its file and line', () => {
  const r = x('- Store it in the brain.');
  bad(r, /^FAIL method\/x\.md:3 - Store it in the brain\.$/m);
  assert.equal(fails(r), 1, r.out);
});

test('fixture: "when one exists" alone is not a brain-less path', () => bad(x('- Store it in the brain when one exists.'), /^FAIL method\/x\.md:3 /m));

test('fixture: a mention passes with "item folder" or "Docs first" on the line, or "item folder" in its heading', () => {
  ok(run(root({ 'method/x.md': '# X\n\n## Brain over the item folders\n\n- Store it in the brain.\n' })));
  ok(x('- Save it in the item folder, and the brain when one exists.'));
  ok(x('- Answer from the brain (Docs first).'));
});

test('fixture: lowercase "docs first" is not the Docs first section name', () => bad(x('- Answer from these docs first (brain first).'), /^FAIL method\/x\.md:3 /m));

test('fixture: file references to brain.md, the CORE section name and headings are not mentions', () => {
  ok(run(root({ 'method/x.md': '# X\n\n## Brain first\n\nNothing about it here.\n\nSee method/brain.md.\n\nCore rule: see CORE.md, Memory and brain.\n' })));
});

test('fixture: "brainstorming" is not a mention', () => ok(x('Use brainstorming.')));

test('fixture: a mention inside a fenced block fails', () => bad(x('```\n- Store it in the brain.\n```'), /^FAIL method\/x\.md:4 - Store it in the brain\.$/m));

test('fixture: "#research:" is a normal line, not a heading', () => bad(x('#research: Store it in the brain.'), /^FAIL method\/x\.md:3 #research: /m));

test('fixture: the plural "brains" is a mention', () => bad(x('- Store it in the project brains.'), /^FAIL method\/x\.md:3 /m));

test('fixture: a root without method/brain.md fails', () => {
  bad(run(root({ 'method/brain.md': null, 'CORE.md': '# Core\n\nNothing here.\n' })), /^FAIL method\/brain\.md: missing \(Docs first layout and optional brain cannot be checked\)$/m);
});

test('fixture: a root with no scanned files exits 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-brain-')).replace(/\\/g, '/');
  scratch.push(dir);
  const r = run(dir);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /^BRAIN-AGNOSTIC COULD NOT CHECK \(no scanned files under /m);
  assert.equal(r.err, '');
});

test('fixture: a scanned path that cannot be read exits 2 with its path and code', () => {
  const dir = root();
  fs.mkdirSync(`${dir}/method/x.md`);
  const r = run(dir);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /^BRAIN-AGNOSTIC COULD NOT CHECK \(method\/x\.md: EISDIR\)$/m);
  assert.equal(r.err, '');
});

test('fixture: skills are scanned recursively and <brain>/x.md is a mention', () => {
  bad(run(root({ 'skills/s/references/r.md': '# R\n\nPath: <brain>/x.md\n' })), /^FAIL skills\/s\/references\/r\.md:3 /m);
});

test('fixture: templates are scanned', () => {
  bad(run(root({ 'templates/t.md': '# T\n\n- Store it in the brain.\n' })), /^FAIL templates\/t\.md:3 /m);
});

test('fixture: Docs first without teach-back.md fails', () => {
  bad(run(root({ 'method/brain.md': BRAIN.replace('teach-back.md, ', '') })), /^FAIL method\/brain\.md: Docs first lacks teach-back\.md$/m);
});

test('fixture: brain.md without the Docs first section fails', () => {
  bad(run(root({ 'method/brain.md': BRAIN.replace('## Docs first', '## Docs') })), /^FAIL method\/brain\.md: no "## Docs first" section$/m);
});

test('fixture: plain technical.md does not stand for the docs/<axis-1>/<axis-2>/ path', () => {
  const brain = BRAIN.replace('docs/<axis-1>/<axis-2>/technical.md', 'technical.md');
  bad(run(root({ 'method/brain.md': brain })), /^FAIL method\/brain\.md: Docs first lacks docs\/<axis-1>\/<axis-2>\/technical\.md$/m);
});

test('fixture: Change and notes repo on two different lines fails', () => {
  const brain = BRAIN.replace('- Change: write to the notes repo.', '- Change: write it.\n- Other: the notes repo.');
  bad(run(root({ 'method/brain.md': brain })), /^FAIL method\/brain\.md: Docs first lacks the Change line$/m);
});

test('fixture: a line making the brain mandatory fails', () => {
  bad(run(root({ 'method/brain.md': `${BRAIN}\nFirst task of the first Item is not it; the first task of the first Item builds it.\n` })), /^FAIL method\/brain\.md:\d+ brain made mandatory$/m);
});

test('fixture: brain.md without "the owner asks for" fails', () => {
  bad(run(root({ 'method/brain.md': BRAIN.replace('the owner asks for', 'the owner wants') })), /^FAIL method\/brain\.md: lacks "the owner asks for"$/m);
});

test('fixture: a Graph queries section without "without a brain" fails', () => {
  bad(run(root({ 'method/brain.md': BRAIN.replace('without a brain', 'with nothing') })), /^FAIL method\/brain\.md: Graph queries lacks "without a brain"$/m);
});

test('fixture: a root that does not exist exits 2 with COULD NOT CHECK', () => {
  const r = run(`${os.tmpdir().replace(/\\/g, '/')}/kaizen-brain-missing-root`);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /^BRAIN-AGNOSTIC COULD NOT CHECK \(/m);
  assert.equal(r.err, '');
});
