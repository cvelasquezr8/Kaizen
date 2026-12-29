// Runs checks/check-lessons.mjs on scratch item folders and a scratch Kaizen root; the repo is never written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const CHECK = `${REPO}/checks/check-lessons.mjs`;
const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const GOOD = '# Lesson: demo\n\n- Date: 2026-12-15\n- Cue: a cue.\n- Evidence: some evidence.\n- Probe result: unprobed.\n';
const HEADER = ['| Date | Lesson | Route | Where | Reason |', '|---|---|---|---|---|'];
const row = (...cells) => `| ${cells.join(' | ')} |`;
const table = (...rows) => `${['# Routing', '', ...HEADER, ...rows].join('\n')}\n`;
const todo = (...lines) => `${['# TODO', '', '## Log', ...lines].join('\n')}\n`;

// A scratch item folder and a scratch Kaizen root that has one valid lesson file, lessons/good.md.
function setup({ log, routing, files = {}, kaizenFiles = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-lessons-')).replace(/\\/g, '/');
  scratch.push(dir);
  const item = `${dir}/item`;
  const kz = `${dir}/kz`;
  fs.mkdirSync(item);
  fs.mkdirSync(`${kz}/lessons`, { recursive: true });
  write(`${kz}/lessons/good.md`, GOOD);
  write(`${kz}/CORE.md`, GOOD);
  if (log !== undefined) write(`${item}/TODO.md`, log);
  if (routing !== undefined) write(`${item}/LESSONS.md`, routing);
  for (const [f, text] of Object.entries(files)) write(`${item}/${f}`, text);
  for (const [f, text] of Object.entries(kaizenFiles)) write(`${kz}/${f}`, text);
  return { dir, item, kz };
}
const run = (args, env = {}) => {
  const r = spawnSync(process.execPath, [CHECK, ...args], { encoding: 'utf8', env: { ...process.env, KAIZEN_ROOT: '', ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const check = (s) => run([s.item, '--kaizen-root', s.kz]);
const one = (lessonLine, ...rows) => setup({ log: todo(lessonLine), routing: table(...rows) });

test('happy path: kaizen, project and dropped routes all pass', () => {
  const s = setup({
    log: todo(
      '- 2026-12-14: did a thing. Lesson: always run the validator before closing a task. More words.',
      '- 2026-12-15: hub note. Lesson for N45: the item rules file wins over the global one.',
      '- 2026-12-16: another thing. Lesson: this one is already written in the runtime doc.',
    ),
    routing: table(
      row('2026-12-14', 'always run the validator before', 'kaizen', 'lessons/good.md', 'method lesson'),
      row('2026-12-15', 'the item rules file wins', 'Project', 'notes/rules.md', 'item rule'),
      row('2026-12-16', 'this one is already written', 'DROPPED', '', 'already in method/runtime.md'),
    ),
    files: { 'notes/rules.md': 'the item rules file wins over everything\n' },
  });
  const r = check(s);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^LESSONS OK 3\/3 routed$/m);
  assert.match(r.out, /^PASS 2026-12-14 always run the validator before closing -> kaizen$/m);
  assert.match(r.out, /^PASS 2026-12-15 the item rules file wins over the global -> project$/m);
  assert.match(r.out, /^PASS 2026-12-16 this one is already written in the runti -> dropped$/m);
});

test('no lessons and no LESSONS.md: LESSONS OK 0/0 routed', () => {
  const r = check(setup({ log: todo('- 2026-12-15: nothing to learn here.') }));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, 'LESSONS OK 0/0 routed\n');
});

test('lowercase lesson: and "Lessons learned" are not lessons', () => {
  const r = check(setup({ log: todo('- 2026-12-15: a lesson: in lowercase.', '- 2026-12-15: Lessons learned: plural form.', '- 2026-12-15: the Lesson word without colon.') }));
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^LESSONS OK 0\/0 routed$/m);
});

test('"Lesson for X:" is detected and its text is what follows that colon', () => {
  const s = one('- 2026-12-15: note. Lesson for the hub: keep one writer per file.', row('2026-12-15', 'keep one writer per', 'dropped', '', 'already a rule'));
  const r = check(s);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^PASS 2026-12-15 keep one writer per file\. -> dropped$/m);
  // The "for" label is not part of the text, so a row that starts with it does not match.
  const bad = check(one('- 2026-12-15: note. Lesson for the hub: keep one writer per file.', row('2026-12-15', 'for the hub: keep one', 'dropped', '', 'x')));
  assert.equal(bad.code, 1, bad.out);
});

test('only the first Lesson: on a line counts', () => {
  const r = check(one('- 2026-12-15: Lesson: first lesson here. Lesson: second one.', row('2026-12-15', 'first lesson here', 'dropped', '', 'x')));
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^LESSONS OK 1\/1 routed$/m);
});

test('a lesson with no row is unrouted', () => {
  const r = check(one('- 2026-12-15: Lesson: nobody routed this lesson.'));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL 2026-12-15 nobody routed this lesson\. \|.*unrouted/m);
  assert.match(r.out, /^LESSONS FAIL 0\/1 routed$/m);
});

test('lessons present and LESSONS.md missing: every lesson is unrouted', () => {
  const r = check(setup({ log: todo('- 2026-12-15: Lesson: first one here.', '- 2026-12-16: Lesson: second one here.') }));
  assert.equal(r.code, 1, r.out);
  assert.equal((r.out.match(/^FAIL .*unrouted/gm) ?? []).length, 2, r.out);
  assert.match(r.out, /^LESSONS FAIL 0\/2 routed$/m);
});

test('a row that matches no lesson is an orphan', () => {
  const s = one('- 2026-12-15: Lesson: a routed lesson here.', row('2026-12-15', 'a routed lesson here', 'dropped', '', 'x'), row('2026-12-15', 'a lesson nobody wrote', 'dropped', '', 'x'));
  const r = check(s);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*a lesson nobody wrote.*orphan/m);
  assert.match(r.out, /^LESSONS FAIL 1\/1 routed$/m);
});

test('a date mismatch leaves the lesson unrouted and the row orphan', () => {
  const r = check(one('- 2026-12-15: Lesson: the dates must agree.', row('2026-12-14', 'the dates must agree', 'dropped', '', 'x')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unrouted/);
  assert.match(r.out, /orphan/);
});

test('a lesson line with no date fails', () => {
  const r = check(setup({ log: todo('- Lesson: this line has no date at all.') }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*no date/m);
  assert.match(r.out, /^LESSONS FAIL 0\/1 routed$/m);
});

test('a row Lesson cell under 10 characters fails', () => {
  const r = check(one('- 2026-12-15: Lesson: short is not enough to route.', row('2026-12-15', 'short', 'dropped', '', 'x')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*short.*(under|less|shorter|at least) ?10/m);
});

test('a row Lesson cell of exactly 10 characters is accepted', () => {
  const r = check(one('- 2026-12-15: Lesson: abcdefghij and more words.', row('2026-12-15', 'abcdefghij', 'dropped', '', 'x')));
  assert.equal(r.code, 0, r.out + r.err);
});

test('whitespace runs are collapsed on both sides before matching', () => {
  const r = check(one('- 2026-12-15: Lesson:   spaces    collapse   here   fine.', row('2026-12-15', 'spaces collapse   here', 'dropped', '', 'x')));
  assert.equal(r.code, 0, r.out + r.err);
});

test('two rows matching the same lesson is ambiguous', () => {
  const r = check(one('- 2026-12-15: Lesson: matched twice by two rows.', row('2026-12-15', 'matched twice by', 'dropped', '', 'x'), row('2026-12-15', 'matched twice by two', 'dropped', '', 'x')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*(ambiguous|more than one|2 rows)/m);
});

test('an unknown route fails', () => {
  const r = check(one('- 2026-12-15: Lesson: a lesson with a bad route.', row('2026-12-15', 'a lesson with a bad', 'archive', '', 'x')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*unknown route/m);
});

test('route kaizen: Where must be an existing file under lessons/', () => {
  const miss = check(one('- 2026-12-15: Lesson: a kaizen lesson file.', row('2026-12-15', 'a kaizen lesson file', 'kaizen', 'lessons/nope.md', 'x')));
  assert.equal(miss.code, 1, miss.out);
  assert.match(miss.out, /^FAIL .*(missing|not found|does not exist)/m);
  const empty = check(one('- 2026-12-15: Lesson: a kaizen lesson file.', row('2026-12-15', 'a kaizen lesson file', 'kaizen', '', 'x')));
  assert.equal(empty.code, 1, empty.out);
});

test('route kaizen: a path escaping lessons/ is rejected even when the target is valid', () => {
  for (const where of ['../CORE.md', 'lessons/../CORE.md', 'CORE.md']) {
    const s = one('- 2026-12-15: Lesson: an escaping kaizen path.', row('2026-12-15', 'an escaping kaizen path', 'kaizen', where, 'x'));
    const r = check(s);
    assert.equal(r.code, 1, `${where}\n${r.out}`);
    assert.match(r.out, /^FAIL .*(outside|escape|inside)/m, where);
  }
  // An absolute path outside lessons/ is rejected; an absolute path inside it is fine.
  const s = one('- 2026-12-15: Lesson: an absolute kaizen path.', '');
  fs.writeFileSync(`${s.item}/LESSONS.md`, table(row('2026-12-15', 'an absolute kaizen path', 'kaizen', `${s.kz}/CORE.md`, 'x')));
  assert.equal(check(s).code, 1);
  fs.writeFileSync(`${s.item}/LESSONS.md`, table(row('2026-12-15', 'an absolute kaizen path', 'kaizen', `${s.kz}/lessons/good.md`, 'x')));
  assert.equal(check(s).code, 0);
});

test('route kaizen: the file needs - Cue:, - Evidence: and - Probe result: lines', () => {
  for (const [missing, text] of [['Cue', GOOD.replace('- Cue:', 'Cue:')], ['Evidence', GOOD.replace('- Evidence:', '* Evidence:')], ['Probe result', GOOD.replace('- Probe result:', '- Probe:')]]) {
    const s = setup({
      log: todo('- 2026-12-15: Lesson: a kaizen lesson file.'),
      routing: table(row('2026-12-15', 'a kaizen lesson file', 'kaizen', 'lessons/bad.md', 'x')),
      kaizenFiles: { 'lessons/bad.md': text },
    });
    const r = check(s);
    assert.equal(r.code, 1, `${missing}\n${r.out}`);
    assert.ok(r.out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(missing)), `${missing} not named\n${r.out}`);
  }
});

test('records: the lesson check refuses an adopted lesson without its probe result or its control run', () => {
  const adopted = GOOD.replace('- Probe result: unprobed.', '- Probe result: no difference found.\n- Control: the same task without it.\n- Decision: adopted.');
  const of = (text) => {
    const s = setup({
      log: todo('- 2026-12-15: Lesson: a kaizen lesson file.'),
      routing: table(row('2026-12-15', 'a kaizen lesson file', 'kaizen', 'lessons/x.md', 'x')),
      kaizenFiles: { 'lessons/x.md': text },
    });
    const r = check(s);
    return [r.code, r.out.split('\n')[0]];
  };
  const refused = (problem) => [1, `FAIL 2026-12-15 a kaizen lesson file. | lessons/x.md ${problem}`];
  const unprobed = adopted.replace('no difference found.', 'unprobed.');
  assert.deepEqual(of(adopted), [0, 'PASS 2026-12-15 a kaizen lesson file. -> kaizen']);
  assert.deepEqual(of(unprobed), refused('is adopted without a probe result'));
  assert.deepEqual(of(adopted.replace('the same task without it.', 'not run.')), refused('is adopted without a control run'));
  assert.deepEqual(of(`\uFEFF${unprobed.replace('- Control: the same task without it.\n', '').replace(/\n/g, '\r\n')}`), refused('is adopted without a probe result and a control run'));
  // What an adopted lesson has not shown is told before the lines the file lacks.
  assert.deepEqual(of(unprobed.replace('- Cue:', 'Cue:')), refused('is adopted without a probe result'));
  assert.deepEqual(of(adopted.replace('- Cue:', 'Cue:')), refused('lacks - Cue:'));
  // A probe line that is not there is a line the file lacks, unless the control is missing too.
  const unlisted = adopted.replace('- Probe result: no difference found.\n', '');
  assert.deepEqual(of(unlisted), refused('lacks - Probe result:'));
  assert.deepEqual(of(unlisted.replace('- Control: the same task without it.\n', '')), refused('is adopted without a control run'));
  // The indented lines right below a key are part of its value.
  const below = (lines) => adopted.replace(' no difference found.', lines);
  assert.equal(of(below('\n  - before: three.\n  - after: none.'))[0], 0);
  assert.deepEqual(of(below('\n  - unprobed.')), refused('is adopted without a probe result'));
  assert.deepEqual(of(adopted.replace(' the same task without it.', '\n  not run.')), refused('is adopted without a control run'));
  assert.deepEqual(of(below('\n\n  - in another paragraph.')), refused('is adopted without a probe result'));
  // Only the start of a value decides.
  assert.deepEqual(of(adopted.replace('no difference found.', 'unprobed, next week.')), refused('is adopted without a probe result'));
  assert.deepEqual(of(adopted.replace('the same task without it.', 'not run yet.')), refused('is adopted without a control run'));
  assert.equal(of(adopted.replace('no difference found.', 'better than the unprobed arm.').replace('the same task without it.', 'the task where it was not run.'))[0], 0);
  assert.equal(of(unprobed.replace('adopted.', 'deferred, to be adopted once probed.'))[0], 0);
  assert.equal(of(unprobed.replace('adopted.', 'adopted by the owner.'))[0], 1);
  // A problem is printed before the lessons that pass, and a file name may begin with two dots.
  const s = setup({
    log: todo('- 2026-12-15: Lesson: a good lesson file.', '- 2026-12-15: Lesson: a kaizen lesson file.'),
    routing: table(row('2026-12-15', 'a good lesson file', 'kaizen', 'lessons/..good.md', 'x'), row('2026-12-15', 'a kaizen lesson file', 'kaizen', 'lessons/x.md', 'x')),
    kaizenFiles: { 'lessons/..good.md': adopted, 'lessons/x.md': unprobed },
  });
  assert.deepEqual(check(s).out.split('\n'), [
    'FAIL 2026-12-15 a kaizen lesson file. | lessons/x.md is adopted without a probe result',
    'PASS 2026-12-15 a good lesson file. -> kaizen',
    'LESSONS FAIL 1/2 routed',
    '',
  ]);
});

test('route project: Where must be a non-empty path to an existing file, relative to the item folder', () => {
  const miss = check(one('- 2026-12-15: Lesson: a project rule file.', row('2026-12-15', 'a project rule file', 'project', 'notes/none.md', 'x')));
  assert.equal(miss.code, 1, miss.out);
  assert.match(miss.out, /^FAIL .*(missing|not found|does not exist)/m);
  const empty = check(one('- 2026-12-15: Lesson: a project rule file.', row('2026-12-15', 'a project rule file', 'project', '', 'x')));
  assert.equal(empty.code, 1, empty.out);
  const s = setup({ log: todo('- 2026-12-15: Lesson: a project rule file.'), routing: table(row('2026-12-15', 'a project rule file', 'project', '', 'x')), files: { 'abs/rules.md': 'about a project rule file here\n' } });
  fs.writeFileSync(`${s.item}/LESSONS.md`, table(row('2026-12-15', 'a project rule file', 'project', `${s.item}/abs/rules.md`, 'x')));
  assert.equal(check(s).code, 0, 'an absolute path to an existing file passes');
});

test('route dropped: Reason is required, and an empty Where does not shift the cells', () => {
  const none = check(one('- 2026-12-15: Lesson: a dropped lesson here.', row('2026-12-15', 'a dropped lesson here', 'dropped', '', '')));
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, /^FAIL .*reason/im);
  const ok = check(one('- 2026-12-15: Lesson: a dropped lesson here.', row('2026-12-15', 'a dropped lesson here', 'dropped', '', 'written in method/runtime.md')));
  assert.equal(ok.code, 0, ok.out);
  // Same row without the padding spaces around the empty cell.
  const tight = check(one('- 2026-12-15: Lesson: a dropped lesson here.', '|2026-12-15|a dropped lesson here|dropped||written in method/runtime.md|'));
  assert.equal(tight.code, 0, tight.out);
});

test('an escaped \\| inside a cell is a literal pipe and does not split the cell', () => {
  const s = one('- 2026-12-15: Lesson: never split rows on " | " in a board edit.', row('2026-12-15', 'never split rows on " \\| " in', 'dropped', '', 'reason with a \\| pipe'));
  const r = check(s);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^LESSONS OK 1\/1 routed$/m);
});

test('an edited Log lesson is unrouted and its old row is an orphan', () => {
  const routing = table(row('2026-12-15', 'run the old command before', 'dropped', '', 'x'));
  const r = check(setup({ log: todo('- 2026-12-15: Lesson: run the new command before closing.'), routing }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unrouted/);
  assert.match(r.out, /orphan/);
});

test('only the first table with the exact header is the routing table, parsed over CRLF too', () => {
  const other = '| Name | Value |\r\n|---|---|\r\n| 2026-12-15 | not a routing row |\r\n\r\n';
  const routing = `# Routing\r\n\r\n${other}${HEADER.map((l) => l.replace('Date', 'date').replace('Reason', 'REASON')).join('\r\n')}\r\n${row('2026-12-15', 'a crlf routed lesson', 'dropped', '', 'x')}\r\n\r\nText after the table.\r\n| 2026-12-15 | after the table | dropped | | x |\r\n`;
  const r = check(setup({ log: todo('- 2026-12-15: Lesson: a crlf routed lesson here.').replace(/\n/g, '\r\n'), routing }));
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^LESSONS OK 1\/1 routed$/m);
});

test('a missing item TODO.md fails with exit 1', () => {
  const r = check(setup({}));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*TODO\.md missing/m);
});

test('the Kaizen root comes from --kaizen-root or from KAIZEN_ROOT', () => {
  const s = setup({ log: todo('- 2026-12-15: Lesson: a kaizen lesson file.'), routing: table(row('2026-12-15', 'a kaizen lesson file', 'kaizen', 'lessons/good.md', 'x')) });
  assert.equal(run([s.item], { KAIZEN_ROOT: s.kz }).code, 0);
  assert.equal(run([s.item, '--kaizen-root', s.kz], { KAIZEN_ROOT: `${s.dir}/nowhere` }).code, 0);
  assert.equal(run([s.item, '--kaizen-root', `${s.dir}/nowhere`], { KAIZEN_ROOT: s.kz }).code, 1);
});

test('usage errors exit 2 with a usage line on stderr', () => {
  const s = setup({ log: todo('- 2026-12-15: nothing.') });
  for (const args of [[], ['--kaizen-root', s.kz], [s.item, '--bogus'], [s.item, '--kaizen-root'], [s.item, '--kaizen-root', '--other']]) {
    const r = run(args);
    assert.equal(r.code, 2, `${args.join(' ')}\n${r.out}${r.err}`);
    assert.match(r.err, /usage/i, args.join(' '));
  }
});

test('route kaizen: a junction inside lessons/ that points outside is rejected', () => {
  const s = one('- 2026-12-15: Lesson: a linked kaizen path.', row('2026-12-15', 'a linked kaizen path', 'kaizen', 'lessons/sub/ext.md', 'x'));
  write(`${s.dir}/outside/ext.md`, GOOD);
  fs.symlinkSync(`${s.dir}/outside`, `${s.kz}/lessons/sub`, 'junction');
  const r = check(s);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*outside lessons\//m);
});

test('one row routes one lesson: a row matching two lessons fails both', () => {
  const s = setup({
    log: todo('- 2026-12-15: Lesson: shared prefix, first ending.', '- 2026-12-15: Lesson: shared prefix, second ending.'),
    routing: table(row('2026-12-15', 'shared prefix', 'dropped', '', 'x')),
  });
  const r = check(s);
  assert.equal(r.code, 1, r.out);
  assert.equal((r.out.match(/^FAIL .*shares its row with 1 other lesson\(s\)/gm) ?? []).length, 2, r.out);
  assert.match(r.out, /^LESSONS FAIL 0\/2 routed$/m);
});

test('"Lesson for <label>:" is detected for a label of any length', () => {
  const label = 'x'.repeat(80);
  const r = check(setup({ log: todo(`- 2026-12-15: Lesson for ${label}: a lesson with a long label.`) }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL 2026-12-15 a lesson with a long label\. \|.*unrouted/m);
});

test('route project: Where may not be the routing file itself', () => {
  const r = check(one('- 2026-12-15: Lesson: a project lesson in the routing file.', row('2026-12-15', 'a project lesson in the', 'project', 'LESSONS.md', 'x')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*Where is the routing file/m);
});

test('route project: the Where file must contain the lesson text', () => {
  const s = setup({
    log: todo('- 2026-12-15: Lesson: a project rule file.'),
    routing: table(row('2026-12-15', 'a project rule file', 'project', 'notes/other.md', 'x')),
    files: { 'notes/other.md': 'unrelated text\n' },
  });
  const r = check(s);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL .*Where notes\/other\.md does not contain the lesson/m);
  write(`${s.item}/notes/other.md`, 'text   before a  project\nrule file and after\n');
  assert.equal(check(s).code, 0, 'a whitespace-normalized substring passes');
});

// The repo docs that describe the check (S1, S2).
const read = (f) => fs.readFileSync(`${REPO}/${f}`, 'utf8');

test('docs: method/lessons.md and lessons/README.md describe the check', () => {
  const library = read('method/lessons.md');
  const loop = read('method/improve-loop.md');
  for (const text of ['node checks/check-lessons.mjs', '.kaizen/overrides.md', 'Every `Lesson:` line']) assert.ok(library.includes(text), `lessons.md lacks ${text}`);
  assert.ok(Buffer.byteLength(library) <= 8192, 'lessons.md is over 8192 bytes');
  assert.ok(Buffer.byteLength(loop) <= 8192, 'improve-loop.md is over 8192 bytes');
  const readme = read('lessons/README.md');
  for (const text of ['| Date | Lesson | Route | Where | Reason |', 'unprobed', 'guard-report.mjs', 'METRICS-REPORT.md']) assert.ok(readme.includes(text), `lessons/README.md lacks ${text}`);
});

test('privacy: lessons carry no task id, no drive path and no private term', () => {
  const termsFile = `${REPO}/checks/private-terms.local.txt`;
  const terms = fs.existsSync(termsFile)
    ? fs.readFileSync(termsFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.toLowerCase())
    : [];
  const files = fs.readdirSync(`${REPO}/lessons`).filter((f) => f.endsWith('.md'));
  assert.ok(files.length > 0);
  for (const f of files) {
    const text = read(`lessons/${f}`);
    assert.doesNotMatch(text, /\b[NRFGTX][0-9]+[a-z]?(-[0-9]+)?\b/, `${f} has a task id`);
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]/, `${f} has a drive-letter path`);
    for (const t of terms) assert.ok(!text.toLowerCase().includes(t), `${f} has a private term`);
  }
});
