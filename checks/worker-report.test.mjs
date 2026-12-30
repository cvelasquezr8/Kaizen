import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { FIELDS, OPTIONAL, STATUSES, parseReport } from '../hooks/worker-report/parse-report.mjs';

// The parser lives in the hook that uses it; the tests below keep running against it.
export { FIELDS, STATUSES, parseReport } from '../hooks/worker-report/parse-report.mjs';

// Writer for a validation code span (D2): N backticks, N longer than the longest run inside, padded when the command starts or ends with a backtick.
const span = (cmd) => {
  const n = Math.max(0, ...[...cmd.matchAll(/`+/g)].map((m) => m[0].length)) + 1;
  const q = '`'.repeat(n);
  const pad = cmd.startsWith('`') || cmd.endsWith('`') ? ' ' : '';
  return `${q}${pad}${cmd}${pad}${q}`;
};

const BASE = {
  status: 'DONE',
  summary: 'Added the parser.',
  files_changed: ['src/a.js - add parser'],
  validation: [`PASS ${span('npm test')}: 12 passed`],
  tdd_evidence: 'RED 2 failing, missing parser / GREEN 12 passed',
  skill_resolution: 'tdd',
  risks: 'none',
  questions: 'none',
  scratch: 'none',
  handoff: 'none',
};
const lines = (over = {}) => FIELDS.flatMap((n) => [].concat(over[n] ?? BASE[n]).map((v) => `${n}: ${v}`));
const wrap = (ls, { eol = '\n', open = '```worker-report', close = '```', before = 'All done.\n\n', after = '' } = {}) =>
  `${before}${open}${eol}${ls.join(eol)}${eol}${close}${after}`;
const report = (over, o) => wrap(lines(over), o);

const accepts = (name, text, opts) => test(`parser accepts ${name}`, () => {
  const r = parseReport(text, opts);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});
const rejects = (name, text, re, opts) => test(`parser rejects ${name}`, () => {
  const r = parseReport(text, opts);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => re.test(e)), `no error matches ${re}: ${JSON.stringify(r.errors)}`);
});

// Valid report per status
accepts('a DONE report', report());
accepts('a DONE_WITH_CONCERNS report', report({ status: 'DONE_WITH_CONCERNS', risks: 'slow suite not run' }));
accepts('a PARTIAL report', report({ status: 'PARTIAL', handoff: 'done T1; pending T2; checks `npm test`: 12 passed' }));
accepts('a BLOCKED report', report({ status: 'BLOCKED', questions: 'Which option?', validation: 'none' }));
accepts('a NEEDS_CONTEXT report', report({ status: 'NEEDS_CONTEXT', questions: 'Which option?', files_changed: 'none', validation: 'none' }));

// Fence rules (S1)
rejects('a reply with no fence', 'status: DONE\nsummary: x\n', /no worker-report fence/);
rejects('two fences', `${report()}\n${report()}`, /more than one/);
rejects('an unclosed fence', `All done.\n\`\`\`worker-report\n${lines().join('\n')}\n`, /unclosed/);
rejects('text after the fence', report(undefined, { after: '\nThanks.' }), /text after/);
accepts('trailing spaces on the fence lines', report(undefined, { open: '```worker-report  ', close: '```  ' }));
accepts('CRLF input', report(undefined, { eol: '\r\n' }));
accepts('whitespace after the fence', report(undefined, { after: '\n\n  \n' }));

// Field rules (S2)
const ls = lines();
const swap = (a, b) => { const c = [...ls]; [c[a], c[b]] = [c[b], c[a]]; return c; };
rejects('an unknown field', wrap([...ls.slice(0, 4), 'extra: x', ...ls.slice(4)]), /unknown field extra/);
rejects('a missing field', wrap(ls.filter((l) => !l.startsWith('scratch:'))), /missing field scratch/);
rejects('a repeated single field', wrap([...ls, 'handoff: none']), /repeated field handoff/);
rejects('a split repeated field', wrap([ls[0], ls[1], ls[2], ls[3], ls[4], 'files_changed: b.js - fix', ...ls.slice(5)]), /split field files_changed/);
rejects('fields in the wrong order', wrap(swap(4, 6)), /out of order/);
rejects('an empty value', report({ summary: '   ' }), /empty value for summary/);
rejects('a line that is not name: value', wrap([...ls, 'free text']), /not a "name: value" line/);
accepts('a value holding ": "', report({ summary: 'Result: all good: really' }));
accepts('two consecutive files_changed lines', report({ files_changed: ['a.js - add', 'b.js - fix'] }));
accepts('three consecutive validation lines', report({ validation: ['PASS `a`: ok', 'KNOWN_FAIL `b`: env down', 'PASS `c`: ok'] }));
rejects('files_changed none next to another line', report({ files_changed: ['none', 'a.js - add'] }), /files_changed none mixed/);
rejects('validation none next to another line', report({ status: 'BLOCKED', questions: 'Q?', validation: ['none', 'PASS `a`: ok'] }), /validation none mixed/);

// Value rules (S3)
rejects('a bad status', report({ status: 'FINISHED' }), /bad status/);
rejects('a bad validation marker', report({ validation: 'OK `npm test`: 12 passed' }), /bad validation marker/);
rejects('a validation command without backticks', report({ validation: 'PASS npm test: 12 passed' }), /not in a code span/);
rejects('an unbalanced backtick run', report({ validation: 'PASS ``npm test`: 12 passed' }), /unbalanced/);
rejects('a span closed by a run of the wrong length', report({ validation: 'PASS `npm test``: 12 passed' }), /unbalanced/);
rejects('a validation line without a result', report({ validation: 'PASS `npm test`' }), /observed result/);
rejects('files_changed without " - "', report({ files_changed: 'src/a.js' }), /bad files_changed/);
rejects('files_changed with an empty path', report({ files_changed: '- add parser' }), /bad files_changed/);
rejects('files_changed with an empty change side', report({ files_changed: 'src/a.js - ' }), /bad files_changed/);
accepts('files_changed with extra spaces after the dash', report({ files_changed: 'a.js -  change' }));
rejects('files_changed with only spaces after the dash', report({ files_changed: 'a.js -   ' }), /bad files_changed/);
rejects('files_changed with an empty path before the dash', report({ files_changed: ' - x' }), /bad files_changed/);
rejects('a validation command of only spaces', report({ validation: 'PASS `   `: ok' }), /validation command is empty/);
rejects('a validation command of one space', report({ validation: 'PASS ` `: ok' }), /validation command is empty/);
rejects('a tab after the opening fence', report(undefined, { open: '```worker-report\t' }), /no worker-report fence/);
rejects('a tab after the closing fence', report(undefined, { close: '```\t' }), /unclosed/);
rejects('a bad skill_resolution', report({ skill_resolution: 'tdd, bad skill!' }), /bad skill_resolution/);
accepts('skill_resolution none', report({ skill_resolution: 'none' }));
accepts('skill_resolution with several skills', report({ skill_resolution: 'tdd, plugin:skill.v2' }));
rejects('a handoff that is not none or done ...', report({ status: 'PARTIAL', handoff: 'pending T2' }), /bad handoff/);

// Status rules (S4)
rejects('DONE with a FAIL line', report({ validation: ['PASS `a`: ok', 'FAIL `b`: broke'] }), /DONE has a FAIL line/);
rejects('DONE with validation none', report({ validation: 'none' }), /DONE cannot report validation: none/);
rejects('DONE_WITH_CONCERNS with risks none', report({ status: 'DONE_WITH_CONCERNS' }), /needs its concern in risks/);
rejects('DONE_WITH_CONCERNS with a FAIL line', report({ status: 'DONE_WITH_CONCERNS', risks: 'r', validation: 'FAIL `b`: broke' }), /DONE_WITH_CONCERNS has a FAIL line/);
rejects('DONE_WITH_CONCERNS with questions set', report({ status: 'DONE_WITH_CONCERNS', risks: 'r', questions: 'Q?' }), /DONE_WITH_CONCERNS needs questions: none/);
rejects('DONE_WITH_CONCERNS with a handoff', report({ status: 'DONE_WITH_CONCERNS', risks: 'r', handoff: 'done T1' }), /DONE_WITH_CONCERNS needs handoff: none/);
rejects('DONE_WITH_CONCERNS with validation none', report({ status: 'DONE_WITH_CONCERNS', risks: 'r', validation: 'none' }), /DONE_WITH_CONCERNS cannot report validation: none/);
rejects('DONE with questions set', report({ questions: 'Q?' }), /DONE needs questions: none/);
rejects('DONE with a handoff', report({ handoff: 'done T1; pending T2; checks x' }), /DONE needs handoff: none/);
rejects('PARTIAL with handoff none', report({ status: 'PARTIAL' }), /PARTIAL needs a handoff/);
rejects('PARTIAL with validation none', report({ status: 'PARTIAL', handoff: 'done T1', validation: 'none' }), /PARTIAL cannot report validation: none/);
rejects('BLOCKED with questions none', report({ status: 'BLOCKED' }), /BLOCKED needs questions/);
rejects('NEEDS_CONTEXT with questions none', report({ status: 'NEEDS_CONTEXT' }), /NEEDS_CONTEXT needs questions/);

// KNOWN_FAIL (D5)
const known = report({ validation: ['PASS `a`: ok', 'KNOWN_FAIL `npm run lint`: 3 old warnings'] });
accepts('KNOWN_FAIL under DONE with no list', known);
accepts('KNOWN_FAIL whose command is in the list', known, { knownFailures: ['npm run lint'] });
rejects('KNOWN_FAIL whose command is not in the list', known, /not in knownFailures/, { knownFailures: ['npm run other'] });

// Code span round trips (D2)
for (const cmd of ['git -C D:/Projects/Kaizen status', 'node -e "a:b"', 'echo a: b', 'echo a`b', 'echo a``b', 'echo `: x', '`lead', 'trail`']) {
  test(`parser round-trips the command ${JSON.stringify(cmd)}`, () => {
    const result = 'ok: 3 passed';
    const r = parseReport(report({ validation: `PASS ${span(cmd)}: ${result}` }));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.fields.commands, [{ marker: 'PASS', command: cmd, result }]);
  });
}

// agents/worker.md (S5, S6, E4)
const worker = readFileSync(new URL('../agents/worker.md', import.meta.url), 'utf8');
const workerLines = worker.split(/\r?\n/);
const template = () => {
  const section = worker.slice(worker.indexOf('## Report'));
  const m = section.match(/^```worker-report\r?\n([\s\S]*?)\r?\n```/m);
  assert.ok(m, 'worker.md Report section has no worker-report fence');
  return m[1].split(/\r?\n/);
};

test('worker.md template field names, in order, equal FIELDS with the optional lines after tdd_evidence', () => {
  const order = FIELDS.flatMap((n) => (n === 'tdd_evidence' ? [n, ...OPTIONAL] : [n]));
  assert.deepEqual(template().map((l) => l.match(/^([a-z_]+):/)?.[1]), order);
});
test('worker.md template status line lists exactly STATUSES', () => {
  const line = template().find((l) => l.startsWith('status:'));
  assert.deepEqual(line.slice('status:'.length).split('|').map((s) => s.trim()), STATUSES);
});
test('worker.md template validation line shows the markers and a backticked placeholder', () => {
  const line = template().find((l) => l.startsWith('validation:'));
  assert.ok(line.includes('PASS | FAIL | KNOWN_FAIL'), line);
  assert.match(line, /`[^`]+`/);
});
test('worker.md template files_changed line shows " - "', () => {
  assert.ok(template().find((l) => l.startsWith('files_changed:')).includes(' - '));
});
test('worker.md keeps the lines the turn-cap relay reads: template status and handoff, PARTIAL sentence, handoff-block bullet', () => {
  const t = template().join('\n');
  assert.match(t, /^status: .*\bPARTIAL\b/m);
  assert.match(t, /^handoff: none when the task is finished; else done .+; pending .+; checks .+$/m);
  assert.match(worker, /^PARTIAL means stopped before the task was finished .*Asked for the report after a turn cap: do no more work/m);
  assert.match(worker, /^- Given a handoff block from an earlier run: rerun its checks first/m);
});

const S5 = {
  L1: 'Put this block last in the reply, in one worker-report fence, with nothing after it.',
  L2: 'One field per line, `name: value`, in the order above; `files_changed` and `validation` repeat once per file or command, or are the single line `none`.',
  L3: 'Mark each command PASS, FAIL or KNOWN_FAIL (a failure the brief lists as a known environmental failure); wrap the command in more backticks than its longest backtick run, with a space inside each end when it starts or ends with a backtick.',
  L4: 'DONE and DONE_WITH_CONCERNS: no FAIL line, at least one command, `questions: none`, `handoff: none`; DONE_WITH_CONCERNS names its concern in `risks`.',
  L5: 'PARTIAL: `handoff` is not `none`. BLOCKED and NEEDS_CONTEXT: `questions` is not `none`; only they may report `validation: none`.',
  L6: 'Orchestrator mapping: DONE -> completed; DONE_WITH_CONCERNS -> completed, read risks before the audit; PARTIAL -> partial; BLOCKED -> blocked; NEEDS_CONTEXT -> interaction_required.',
  L7: 'A report without this block, or with a malformed one, counts as a truncated run.',
};
for (const [id, line] of Object.entries(S5)) {
  test(`worker.md holds line ${id} as a whole line`, () => {
    assert.ok(workerLines.includes(line), `line missing: ${line}`);
  });
}

test('build lines: the worker brief names the Task type line and the report takes cause and simplify at their place only', () => {
  const brief = readFileSync(new URL('../method/worker-brief.md', import.meta.url), 'utf8');
  assert.match(brief, /^- .*`Task type: <type>`/m);

  // the ten fields with lines put in after the field named
  const putAfter = (field, ...extra) => wrap(lines().flatMap((l) => (l.startsWith(`${field}:`) ? [l, ...extra] : [l])));
  const cause = 'cause: src/a.js:3 the sum starts at one';
  const simplify = 'simplify: nothing to change';

  const both = parseReport(putAfter('tdd_evidence', cause, simplify));
  assert.deepEqual(both.errors, []);
  assert.deepEqual([both.fields.cause, both.fields.simplify], ['src/a.js:3 the sum starts at one', 'nothing to change']);
  for (const one of [cause, simplify]) assert.deepEqual(parseReport(putAfter('tdd_evidence', one)).errors, [], one);

  const refused = [
    [putAfter('handoff', cause), 'fields out of order'],
    [putAfter('validation', simplify), 'fields out of order'],
    [putAfter('tdd_evidence', simplify, cause), 'fields out of order'],
    [putAfter('tdd_evidence', cause, cause), 'repeated field cause'],
    [putAfter('tdd_evidence', simplify, simplify), 'repeated field simplify'],
    [putAfter('tdd_evidence', 'cause:'), 'empty value for cause'],
    [putAfter('tdd_evidence', 'simplify:  '), 'empty value for simplify'],
  ];
  for (const [text, error] of refused) assert.deepEqual(parseReport(text).errors, [error]);
});

test('WORKER_REPORT_FILE report parses', { skip: !process.env.WORKER_REPORT_FILE }, () => {
  const r = parseReport(readFileSync(process.env.WORKER_REPORT_FILE, 'utf8'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  console.log(`status: ${r.status}`);
});
