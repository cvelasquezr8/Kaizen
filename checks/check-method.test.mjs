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
const READS = ['method', 'templates', 'catalog', 'evidence', 'lessons', 'changelog', 'hooks', 'tools', 'ROADMAP.md', 'CHANGELOG.md', 'CORE.md'];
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
