import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('./readme-status.mjs', import.meta.url));
// The module is loaded inside each case, so a missing implementation fails the case and not the whole file.
const load = () => import(pathToFileURL(script).href);
const run = (dir) => spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });

const row = (id, state, updated) => `| ${id} Name | ${state} | \`npm test\` | | ${updated} |`;
const statusOf = (...rows) => ['# Status', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
const readmeText = (eol, ...body) => ['# Sample', '', 'Status: active', 'Updated: 2026-11-01', ...body, '', '## Goal', 'Keep this.', ''].join(eol);
const BOARD = (d, i, p, o, id, date) => `Board: ${d} done, ${i} in progress, ${p} pending, ${o} other; last close ${id} ${date}`;

function item(t, { rows, readme, status }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-readme-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (status !== null) fs.writeFileSync(path.join(dir, 'STATUS.md'), status ?? statusOf(...rows));
  if (readme !== undefined && readme !== null) fs.writeFileSync(path.join(dir, '00-README.md'), readme);
  return { dir, readme: path.join(dir, '00-README.md') };
}
const rows = [row('T1', 'done', '2026-12-01'), row('T2', 'done', '2026-12-03'), row('T3', 'in progress', '2026-12-09'), row('T4', 'pending', '2026-12-10'), row('T5', 'blocked', '2026-12-11')];

test('Updated is set to the latest Updated date of the done rows only', (t) => {
  const w = item(t, { rows, readme: readmeText('\n') });
  const r = run(w.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(w.readme, 'utf8'), /^Updated: 2026-12-03$/m);
});

test('one Board line is written right after Updated, with the counts and the last close', (t) => {
  const w = item(t, { rows, readme: readmeText('\n') });
  run(w.dir);
  const lines = fs.readFileSync(w.readme, 'utf8').split('\n');
  const at = lines.indexOf('Updated: 2026-12-03');
  assert.equal(lines[at + 1], BOARD(2, 1, 1, 1, 'T2', '2026-12-03'));
  assert.equal(lines.filter((l) => l.startsWith('Board:')).length, 1);
});

test('a later run replaces the Board line and never duplicates it', (t) => {
  const w = item(t, { rows, readme: readmeText('\n') });
  run(w.dir);
  fs.writeFileSync(path.join(w.dir, 'STATUS.md'), statusOf(...rows, row('T6', 'done', '2026-12-04')));
  run(w.dir);
  const text = fs.readFileSync(w.readme, 'utf8');
  assert.equal(text.split('\n').filter((l) => l.startsWith('Board:')).length, 1);
  assert.ok(text.includes(BOARD(3, 1, 1, 1, 'T6', '2026-12-04')));
  assert.match(text, /^Updated: 2026-12-04$/m);
});

test('the last close is the last board row among those with the latest date', (t) => {
  const w = item(t, { rows: [row('T1', 'done', '2026-12-03'), row('T2', 'done', '2026-12-01'), row('T3', 'done', '2026-12-03')], readme: readmeText('\n') });
  run(w.dir);
  assert.ok(fs.readFileSync(w.readme, 'utf8').includes(BOARD(3, 0, 0, 0, 'T3', '2026-12-03')));
});

test('CRLF stays CRLF and every other byte is identical', (t) => {
  const before = readmeText('\r\n');
  const w = item(t, { rows, readme: before });
  run(w.dir);
  const after = fs.readFileSync(w.readme, 'utf8');
  assert.equal(after, before.replace('Updated: 2026-11-01', `Updated: 2026-12-03\r\n${BOARD(2, 1, 1, 1, 'T2', '2026-12-03')}`));
  assert.equal((after.match(/(?<!\r)\n/g) ?? []).length, 0);
});

test('LF stays LF', (t) => {
  const w = item(t, { rows, readme: readmeText('\n') });
  run(w.dir);
  const text = fs.readFileSync(w.readme, 'utf8');
  assert.match(text, /^Board: /m);
  assert.equal(text.includes('\r'), false);
});

test('Status is never touched', (t) => {
  const w = item(t, { rows: [row('T1', 'done', '2026-12-01')], readme: readmeText('\n').replace('Status: active', 'Status: closed') });
  run(w.dir);
  const text = fs.readFileSync(w.readme, 'utf8');
  assert.match(text, /^Updated: 2026-12-01$/m);
  assert.match(text, /^Status: closed$/m);
});

test('a second run leaves the bytes and the mtime unchanged', (t) => {
  const w = item(t, { rows, readme: readmeText('\r\n') });
  run(w.dir);
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(w.readme, old, old);
  const bytes = fs.readFileSync(w.readme);
  const r = run(w.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.readFileSync(w.readme).equals(bytes));
  assert.equal(fs.statSync(w.readme).mtimeMs, old.getTime());
});

test('no README: nothing is written, one message, exit 0', (t) => {
  const w = item(t, { rows });
  const r = run(w.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(w.readme), false);
  assert.equal(r.stdout.split(/\r?\n/).filter(Boolean).length, 1);
});

test('no Updated line: nothing is written, one message, exit 0', (t) => {
  const before = '# Sample\n\nStatus: active\n';
  const w = item(t, { rows, readme: before });
  const r = run(w.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(w.readme, 'utf8'), before);
  assert.equal(r.stdout.split(/\r?\n/).filter(Boolean).length, 1);
});

test('no done row: nothing is written, one message, exit 0', (t) => {
  const before = readmeText('\n');
  const w = item(t, { rows: [row('T1', 'pending', '2026-12-01')], readme: before });
  const r = run(w.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(w.readme, 'utf8'), before);
  assert.equal(r.stdout.split(/\r?\n/).filter(Boolean).length, 1);
});

test('an unreadable or missing STATUS.md exits 2 and the README bytes are unchanged', (t) => {
  const before = readmeText('\n');
  const missing = item(t, { status: null, readme: before });
  assert.equal(run(missing.dir).status, 2);
  assert.equal(fs.readFileSync(missing.readme, 'utf8'), before);
  const folder = item(t, { status: null, readme: before });
  fs.mkdirSync(path.join(folder.dir, 'STATUS.md'));
  assert.equal(run(folder.dir).status, 2);
  assert.equal(fs.readFileSync(folder.readme, 'utf8'), before);
});

test('syncReadme tells the caller whether it wrote', async (t) => {
  const w = item(t, { rows, readme: readmeText('\n') });
  const { syncReadme } = await load();
  assert.equal(syncReadme(w.dir).wrote, true);
  assert.equal(syncReadme(w.dir).wrote, false);
});

test('F6 a State that is not exactly a board word counts as other', (t) => {
  const w = item(t, { rows: [row('T1', 'done', '2026-12-01'), row('T2', 'Done', '2026-12-05'), row('T3', 'In Progress', '2026-12-06')], readme: readmeText('\n') });
  run(w.dir);
  const text = fs.readFileSync(w.readme, 'utf8');
  assert.match(text, /^Updated: 2026-12-01$/m);
  assert.ok(text.includes(BOARD(1, 0, 0, 2, 'T1', '2026-12-01')));
});

test('F7 only an Updated line in the header is rewritten', (t) => {
  const before = '# Sample\n\nStatus: active\n\n## Notes\nUpdated: 2020-01-01\n';
  const none = item(t, { rows, readme: before });
  const r = run(none.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(none.readme, 'utf8'), before);
  assert.equal(r.stdout.split(/\r?\n/).filter(Boolean).length, 1);
  const both = item(t, { rows, readme: readmeText('\n').replace('Keep this.', 'Updated: 2020-01-01') });
  run(both.dir);
  const text = fs.readFileSync(both.readme, 'utf8');
  assert.match(text, /^Updated: 2026-12-03$/m);
  assert.match(text, /^Updated: 2020-01-01$/m);
});

test('F11 bytes that are not valid UTF-8 survive the rewrite', (t) => {
  const head = Buffer.from('# Sample\nStatus: active\nUpdated: 2026-11-01\n\n## Notes\n');
  const w = item(t, { rows, readme: Buffer.concat([head, Buffer.from([0xff, 0xfe, 0x0a])]) });
  run(w.dir);
  const expected = Buffer.concat([Buffer.from(`# Sample\nStatus: active\nUpdated: 2026-12-03\n${BOARD(2, 1, 1, 1, 'T2', '2026-12-03')}\n\n## Notes\n`), Buffer.from([0xff, 0xfe, 0x0a])]);
  assert.ok(fs.readFileSync(w.readme).equals(expected));
});

test('F11 every Board line of the header is replaced by one right after Updated, the body is left alone', (t) => {
  const before = '# Sample\nBoard: old\nStatus: active\nUpdated: 2026-11-01\nBoard: older\n\n## Goal\nBoard: keep\n';
  const w = item(t, { rows, readme: before });
  run(w.dir);
  assert.equal(fs.readFileSync(w.readme, 'utf8'), `# Sample\nStatus: active\nUpdated: 2026-12-03\n${BOARD(2, 1, 1, 1, 'T2', '2026-12-03')}\n\n## Goal\nBoard: keep\n`);
  const bytes = fs.readFileSync(w.readme);
  run(w.dir);
  assert.ok(fs.readFileSync(w.readme).equals(bytes));
});
