// Rule 4 of checks/check-core.mjs (the "When X, read Y" pointer table holds exactly the canonical rows).
// The script runs on scratch copies of CORE.md; the repo is never written.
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

// Index of the first data row of the pointer table (after the header and separator lines) and the row count.
function tableRows(lines) {
  const heading = lines.findIndex((l) => l === '## When X, read Y');
  assert.ok(heading >= 0, 'CORE.md has the pointer table heading');
  const first = lines.findIndex((l, i) => i > heading && l.startsWith('|')) + 2;
  let end = first;
  while (end < lines.length && lines[end].startsWith('|')) end++;
  return { first, end };
}

// A scratch root holding a copy of CORE.md changed by `mutate(lines, firstDataRow, endRow)`; the catalog and the script are copied too.
function rootWith(mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-core-')).replace(/\\/g, '/');
  scratch.push(root);
  fs.cpSync(`${REPO}/catalog`, `${root}/catalog`, { recursive: true });
  // The script runs from its own copy so no machine-local file next to the repo script can change the result.
  fs.mkdirSync(`${root}/checks`);
  fs.copyFileSync(`${REPO}/checks/check-core.mjs`, `${root}/checks/check-core.mjs`);
  const lines = fs.readFileSync(`${REPO}/CORE.md`, 'utf8').split('\r\n');
  const { first, end } = tableRows(lines);
  // CORE.md sits a few bytes under its size cap, so a copy that grows would fail the size rule too. Line 5 is shortened
  // to leave the room; it keeps the one phrase of it that rule 3 reads.
  if (mutate) lines[4] = 'Practice: a marked rule binds in full.';
  const out = mutate ? mutate(lines, first, end) || lines : lines;
  fs.writeFileSync(`${root}/CORE.md`, out.join('\r\n'));
  return root;
}
function check(root) {
  const r = spawnSync(process.execPath, [`${root}/checks/check-core.mjs`, root], { encoding: 'utf8', env: { ...process.env, KAIZEN_ALLOW_NO_PRIVATE_TERMS: '1' } });
  const out = r.stdout;
  return {
    code: r.status,
    out,
    rule4: out.split(/\r?\n/).find((l) => /^(PASS|FAIL) 4 pointer table/.test(l)) || '',
    failed: out.split(/\r?\n/).filter((l) => l.startsWith('FAIL')),
  };
}
// The mutation must trip rule 4 and no other rule, so the failure is attributable to the table.
function assertOnlyRule4Fails(r, expected) {
  assert.equal(r.code, 1, r.out);
  assert.equal(r.failed.length, 1, r.out);
  assert.match(r.rule4, /^FAIL 4 pointer table/);
  assert.match(r.rule4, expected);
}

test('a copy of the real CORE.md passes rule 4 with 21 rows and no mismatching row', () => {
  const r = check(rootWith());
  assert.equal(r.code, 0, r.out);
  assert.match(r.rule4, /^PASS 4 pointer table: 21 rows, mismatching rows \[\] against/);
});

test('the scratch run uses its own script copy, with no private terms file next to it', () => {
  const root = rootWith();
  assert.ok(fs.existsSync(`${root}/checks/check-core.mjs`));
  assert.ok(!fs.existsSync(`${root}/checks/private-terms.local.txt`));
  const r = check(root);
  assert.match(r.out, /^NOTE no private-terms\.local\.txt/m);
});

test('a copy with one row removed fails rule 4', () => {
  const r = check(rootWith((lines, first) => { lines.splice(first + 4, 1); }));
  assertOnlyRule4Fails(r, /20 rows/);
});

test('a copy with the last row removed fails rule 4', () => {
  const r = check(rootWith((lines, first, end) => { lines.splice(end - 1, 1); }));
  assertOnlyRule4Fails(r, /20 rows/);
});

// A copy whose one line starting with `start` is rewritten by `fn` must fail the required phrases rule, naming `missing`.
function failsRule3(start, fn, missing) {
  const r = check(rootWith((lines) => {
    const i = lines.findIndex((l) => l.startsWith(start));
    assert.ok(i >= 0, start);
    const changed = fn(lines[i]);
    assert.notEqual(changed, lines[i], 'the mutation changed nothing');
    lines[i] = changed;
  }));
  assert.equal(r.code, 1, r.out);
  assert.equal(r.failed.length, 1, r.out);
  assert.match(r.failed[0], /^FAIL 3 required phrases/);
  assert.ok(r.out.includes(missing), r.out);
}

test('a copy whose line 5 says a marked rule does not bind in full fails rule 3', () => {
  failsRule3('Practice:', (l) => l.replace('a marked rule binds in full', 'a marked rule does not bind in full'), 'a marked rule binds in full');
});

test('a copy with the old plan bar fails rule 3', () => {
  failsRule3('- Plan judge:', () => '- Plan judge: a blind model that did not write the plan refutes it against the rubric; only findings the finding verifier confirms cut the score. Approve only at 90/100 or more. (in part)', 'The score is advice');
});

test('a copy with the old panel rule fails rule 3', () => {
  failsRule3('- Auditors reported by risk tier', (l) => l.replace(/high adds the risk panel:.*?(?= A tool computes)/, 'high adds the three-lens panel.'), 'one blind `critic`');
});

test('a copy without the three-agent flag form fails rule 3', () => {
  failsRule3('- Auditors reported by risk tier', (l) => l.replace(' (`risk high, three-agent panel`)', ''), 'risk high, three-agent panel');
});

test('a copy whose recheck need not find the fixes fails rule 3', () => {
  failsRule3('- Plan judge:', (l) => l.replace('finds those fixes in place.', 'does not need to find the fixes.'), 'finds those fixes in place');
});

test('a copy without the in part marker on the plan judge fails rule 3', () => {
  failsRule3('- Plan judge:', (l) => l.replace(' (in part)', ''), '(in part)');
});

test('a copy without the guidance mark on the catalog row fails rule 4 and names row 11', () => {
  const r = check(rootWith((lines, first) => { lines[first + 10] = lines[first + 10].replace(' (guidance)', ''); }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[11\]/);
});
test('a copy with one row added fails rule 4', () => {
  const r = check(rootWith((lines, first, end) => { lines.splice(end, 0, '| An extra situation | `method/extra.md` |'); }));
  assertOnlyRule4Fails(r, /22 rows/);
});

test('a copy with a row duplicated fails rule 4', () => {
  const r = check(rootWith((lines, first) => { lines.splice(first, 0, lines[first]); }));
  assertOnlyRule4Fails(r, /22 rows/);
});

test('a copy with the When text of one row changed fails rule 4 and names the row', () => {
  const r = check(rootWith((lines, first) => { lines[first + 2] = lines[first + 2].replace('Writing a task table', 'Drafting a task table'); }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[3\]/);
});

test('a copy with a When cell cut to a prefix fails rule 4 and names the row', () => {
  const r = check(rootWith((lines, first) => { lines[first + 4] = lines[first + 4].replace('| Closing a task, auditors, finding verifier, corrections |', '| Closing a task |'); }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[5\]/);
});

test('a copy with the memory row still naming graph queries and an inbox fails rule 4 and names row 7', () => {
  const r = check(rootWith((lines, first) => { lines[first + 6] = '| Memory, item folder or brain, graph queries, inbox and gaps | `method/brain.md` |'; }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[7\]/);
});

test('a copy with a case-only change in a When cell fails rule 4 and names the row', () => {
  const r = check(rootWith((lines, first) => { lines[first + 4] = lines[first + 4].replace('Closing a task', 'closing a task'); }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[5\]/);
});

test('a copy with the backticks removed around a Read target fails rule 4 and names the row', () => {
  const r = check(rootWith((lines, first) => { lines[first + 9] = lines[first + 9].replace('`method/docs.md`', 'method/docs.md'); }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[10\]/);
});

test('a copy with the Read target of one row changed fails rule 4 and names the row', () => {
  const r = check(rootWith((lines, first) => { lines[first + 7] = lines[first + 7].replace('`method/safety.md`', '`method/other.md`'); }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[8\]/);
});

test('a copy with two rows swapped fails rule 4 and names both rows', () => {
  const r = check(rootWith((lines, first) => { [lines[first + 1], lines[first + 9]] = [lines[first + 9], lines[first + 1]]; }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[2,10\]/);
});

test('a copy with a changed table header fails rule 4', () => {
  const r = check(rootWith((lines, first) => { lines[first - 2] = '| Situation | Read |'; }));
  assertOnlyRule4Fails(r, /21 rows, mismatching rows \[\]/);
});

test('a copy without the plan judge row or with another target for it fails rule 4 and names row 16', () => {
  const gone = check(rootWith((lines, first) => { lines.splice(first + 15, 1); }));
  assertOnlyRule4Fails(gone, /20 rows, mismatching rows \[16,17,18,19,20,21\]/);
  const moved = check(rootWith((lines, first) => { lines[first + 15] = lines[first + 15].replace('`method/plan-judge.md`', '`method/planning.md`'); }));
  assertOnlyRule4Fails(moved, /21 rows, mismatching rows \[16\]/);
});

test('a copy with another target in one of the split file rows fails rule 4 and names the row', () => {
  ['risk', 'worker-brief', 'lessons', 'hidden-judge', 'watchdog'].forEach((name, i) => {
    const r = check(rootWith((lines, first) => { lines[first + 16 + i] = lines[first + 16 + i].replace(`\`method/${name}.md\``, '`method/other.md`'); }));
    assertOnlyRule4Fails(r, new RegExp(`21 rows, mismatching rows \\[${17 + i}\\]`));
  });
});

test('a copy without the store of project skills, scripts and hooks fails rule 3', () => {
  failsRule3('- A project lesson goes', (l) => l.replace(/ One that must be a skill.*$/, ''), 'One that must be a skill, script or hook goes');
});

test('a copy without repetition inside one project as a signal fails rule 3', () => {
  failsRule3('- The improvement loop runs only on a signal', (l) => l.replace(/; inside one project also[^.]*/, ''), 'inside one project also something that repeats there');
});

// A copy whose memory bullet about save conflicts is replaced whole by `bullet`.
function rootWithConflictsBullet(bullet) {
  return rootWith((lines) => {
    const i = lines.findIndex((l) => l.includes('Judge memory-save conflicts'));
    assert.ok(i >= 0, 'CORE.md has the save conflicts bullet');
    lines[i] = bullet;
  });
}

test('a copy that asks for no session summary passes', () => {
  const r = check(rootWithConflictsBullet('- Judge memory-save conflicts in the same turn. (guidance)'));
  assert.equal(r.code, 0, r.out);
});

test('a copy that does not judge save conflicts in the same turn fails rule 3', () => {
  const r = check(rootWithConflictsBullet('- Judge memory-save conflicts later. (guidance)'));
  assert.equal(r.code, 1, r.out);
  assert.equal(r.failed.length, 1, r.out);
  assert.match(r.failed[0], /^FAIL 3 required phrases/);
  assert.ok(r.out.includes('Memory and brain: "in the same turn"'), r.out);
});
