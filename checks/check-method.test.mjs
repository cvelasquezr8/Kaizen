// Runs checks/check-method.mjs on the repo and on scratch copies of what it reads; the repo is never written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const CHECK = `${REPO}/checks/check-method.mjs`;
const READS = ['method', 'templates', 'skills/systematic-debugging', 'catalog', 'evidence', 'lessons', 'changelog', 'hooks', 'tools', 'ROADMAP.md', 'CHANGELOG.md', 'CORE.md'];
const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// A scratch root holding a copy of everything the checker reads; a test then breaks one thing.
function root(change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-method-')).replace(/\\/g, '/');
  scratch.push(dir);
  for (const n of READS) if (fs.existsSync(`${REPO}/${n}`)) fs.cpSync(`${REPO}/${n}`, `${dir}/${n}`, { recursive: true });
  change(dir);
  return dir;
}
const run = (dir) => {
  const env = { ...process.env, KAIZEN_ALLOW_NO_PRIVATE_TERMS: '1' };
  const r = spawnSync(process.execPath, [CHECK, ...(dir ? [dir] : [])], { encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const POINTER = /^Older entries:.*$/m;
const NAME = 'pointer line to changelog/ names exactly the archive files';
const editChangelog = (dir, fn) => {
  const f = `${dir}/CHANGELOG.md`;
  fs.writeFileSync(f, fn(fs.readFileSync(f, 'utf8')));
};
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
// The run failed on exactly this one FAIL line and nothing else, with no stack trace.
function failsOnly(r, line) {
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`^${esc(line)}$`, 'm'));
  assert.equal((r.out.match(/^FAIL /gm) || []).length, 1, r.out);
  assert.match(r.out, /^METHOD FAIL \(1 failing checks\)$/m);
  assert.equal(r.err, '');
}

test('the repo passes: METHOD OK and exit 0', () => {
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /METHOD OK/);
});

test('a scratch copy of the repo passes: the copy holds everything the checker reads', () => {
  const r = run(root());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /METHOD OK/);
});

test('a folder named x.md in changelog/ fails with one problem line and no crash', () => {
  failsOnly(run(root((d) => fs.mkdirSync(`${d}/changelog/x.md`))), 'FAIL changelog | changelog/x.md is not a file');
});

test('a CHANGELOG without the pointer line to changelog/ fails', () => {
  failsOnly(run(root((d) => editChangelog(d, (t) => t.replace(POINTER, '')))), `FAIL CHANGELOG.md | ${NAME} | line "Older entries:" missing`);
});

test('a pointer that names a missing archive file fails', () => {
  const r = run(root((d) => editChangelog(d, (t) => t.replace('changelog/2026-12-05.md', 'changelog/2099-01-01.md'))));
  failsOnly(r, `FAIL CHANGELOG.md | ${NAME} | not an archive file: changelog/2099-01-01.md; not named: changelog/2026-12-05.md`);
});

test('a pointer that omits an archive file fails', () => {
  const r = run(root((d) => editChangelog(d, (t) => t.replace(/, `changelog\/2026-12-05\.md`/, ''))));
  failsOnly(r, `FAIL CHANGELOG.md | ${NAME} | not named: changelog/2026-12-05.md`);
});

test('a pointer outside changelog/ fails', () => {
  const r = run(root((d) => editChangelog(d, (t) => t.replace(POINTER, (l) => l.replace(/\.$/, ', `changelog/../CORE.md`.')))));
  failsOnly(r, `FAIL CHANGELOG.md | ${NAME} | not an archive file: changelog/../CORE.md`);
});

test('a pointer that names a folder inside changelog/ fails', () => {
  const r = run(root((d) => { fs.mkdirSync(`${d}/changelog/sub`); editChangelog(d, (t) => t.replace(POINTER, (l) => l.replace(/\.$/, ', `changelog/sub`.'))); }));
  failsOnly(r, `FAIL CHANGELOG.md | ${NAME} | not an archive file: changelog/sub`);
});

test('an improve-loop without the unmeasured-cost phrase fails the decision phrases check', () => {
  const r = run(root((d) => { const f = `${d}/method/improve-loop.md`; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('UNKNOWN, never zero', 'unknown')); }));
  failsOnly(r, 'FAIL method/improve-loop.md | decision phrases present | UNKNOWN, never zero');
});

test('a plain report template without its glossary heading fails the required headings check', () => {
  const r = run(root((d) => { const f = `${d}/templates/plain-report.md`; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^## Glosario\r?\n/m, '')); }));
  failsOnly(r, 'FAIL templates/plain-report.md | required headings present | Glosario');
});

test('a close step without the plain report line fails the decision phrases check', () => {
  const r = run(root((d) => { const f = `${d}/method/planning.md`; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^Plain report: .*\r?\n/m, '')); }));
  failsOnly(r, 'FAIL method/planning.md | decision phrases present | PLAIN-REPORT.md || `templates/plain-report.md`');
});

// A break in a scratch copy of one file must fail on exactly one line.
const edit = (d, rel, fn) => { const f = `${d}/${rel}`; fs.writeFileSync(f, fn(fs.readFileSync(f, 'utf8'))); };

test('templates: postmortem has its five sections', () => {
  const ok = run(REPO);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /^PASS templates\/postmortem\.md \| required headings present$/m);
  assert.match(ok.out, /^PASS templates\/postmortem\.md \| trigger equals CORE pointer row \|/m);
  for (const h of ['Timeline', 'What the logs showed', 'What was missing from the logs', 'Root cause', 'Fix']) {
    const r = run(root((d) => edit(d, 'templates/postmortem.md', (t) => t.replace(`## ${h}\r\n`, ''))));
    failsOnly(r, `FAIL templates/postmortem.md | required headings present | ${h}`);
  }
});

test('templates: overrides has logger conventions', () => {
  const ok = run(REPO);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /^PASS templates\/overrides\.md \| required headings present$/m);
  assert.match(ok.out, /^PASS templates\/overrides\.md \| trigger equals CORE pointer row \|/m);
  failsOnly(run(root((d) => edit(d, 'templates/overrides.md', (t) => t.replace('## Logger conventions\r\n', '')))), 'FAIL templates/overrides.md | required headings present | Logger conventions');
  for (const label of ['Logger:', 'Levels:', 'Id fields:', 'Redaction:', 'Where logs go:']) {
    const r = run(root((d) => edit(d, 'templates/overrides.md', (t) => t.replaceAll(label, 'x:'))));
    failsOnly(r, `FAIL templates/overrides.md | decision phrases present | ${label}`);
  }
});

test('lanes: change plan declares production code', () => {
  const ok = run(REPO);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /^PASS method\/lanes\.md \| decision phrases present$/m);
  for (const phrase of ['`Production code: yes|no`', '`Failure point | Event | Level | Ids | Cause | Decision | Upstream status`']) {
    const r = run(root((d) => edit(d, 'method/lanes.md', (t) => t.replaceAll(phrase, 'x'))));
    failsOnly(r, `FAIL method/lanes.md | decision phrases present | ${phrase}`);
  }
});

test('debugging: production failure points to the postmortem', () => {
  const ok = run(REPO);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /^PASS skills\/systematic-debugging\/SKILL\.md \| decision phrases present$/m);
  for (const phrase of ['production failure', 'templates/postmortem.md']) {
    const r = run(root((d) => edit(d, 'skills/systematic-debugging/SKILL.md', (t) => t.replaceAll(phrase, 'x'))));
    failsOnly(r, `FAIL skills/systematic-debugging/SKILL.md | decision phrases present | ${phrase}`);
  }
});

test('templates: extra sections are allowed', () => {
  const r = run(root((d) => {
    edit(d, 'templates/postmortem.md', (x) => x.replace('## What the logs showed\r\n', '## Extra notes\r\nAnything else worth keeping.\r\n\r\n## What the logs showed\r\n'));
    edit(d, 'templates/overrides.md', (x) => `${x}\r\n## Other rules\r\nProject rules that are not about logs.\r\n`);
  }));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^METHOD OK$/m);
  assert.equal((r.out.match(/^FAIL /gm) || []).length, 0, r.out);
});

test('pins: planning.md without a plan judge rule fails', () => {
  const r = run(root((d) => edit(d, 'method/planning.md', (x) => x.replaceAll('Only CONFIRMED findings fail a gate or cut a row', 'x'))));
  failsOnly(r, 'FAIL method/planning.md | decision phrases present | Only CONFIRMED findings fail a gate or cut a row');
});

test('pins: plan template without the verdicts total fails', () => {
  const r = run(root((d) => edit(d, 'templates/plan.md', (x) => x.replaceAll('--verdicts', 'x'))));
  failsOnly(r, 'FAIL templates/plan.md | decision phrases present | --verdicts');
});

test('pins: plan-judge template without the proportion rule fails', () => {
  const r = run(root((d) => edit(d, 'templates/plan-judge.md', (x) => x.replaceAll('Proof is sized to the deliverable', 'x'))));
  failsOnly(r, 'FAIL templates/plan-judge.md | decision phrases present | Proof is sized to the deliverable');
});
