import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export const FIELDS = ['status', 'summary', 'files_changed', 'validation', 'tdd_evidence', 'skill_resolution', 'risks', 'questions', 'scratch', 'handoff'];
export const STATUSES = ['DONE', 'DONE_WITH_CONCERNS', 'PARTIAL', 'BLOCKED', 'NEEDS_CONTEXT'];
const MARKERS = ['PASS', 'FAIL', 'KNOWN_FAIL'];
const MULTI = ['files_changed', 'validation'];

// validation value: `<marker> <code span>: <observed result>`; the span follows CommonMark (N backticks, first later run of exactly N closes it).
function parseValidation(v) {
  const marker = v.split(' ')[0];
  if (!MARKERS.includes(marker)) return `bad validation marker: ${marker}`;
  const open = v.slice(marker.length + 1).match(/^`+/);
  if (!open) return 'validation command is not in a code span';
  const n = open[0].length;
  const rest = v.slice(marker.length + 1 + n);
  const end = [...rest.matchAll(/`+/g)].find((m) => m[0].length === n)?.index;
  if (end === undefined) return 'unbalanced backtick span in validation';
  let command = rest.slice(0, end);
  if (/^ .* $/s.test(command) && command.trim()) command = command.slice(1, -1);
  const tail = rest.slice(end + n);
  if (!command.trim()) return 'validation command is empty';
  if (!tail.startsWith(': ') || !tail.slice(2).trim()) return 'validation needs ": <observed result>" after the code span';
  return { marker, command, result: tail.slice(2) };
}

// shortcut: parser lives in the test until the worker-report hook owns it; move it there then.
export function parseReport(text, { knownFailures } = {}) {
  const errors = [];
  const fail = (m) => errors.push(m);
  const lines = text.split(/\r?\n/);
  const opens = lines.flatMap((l, i) => (/^```worker-report[ ]*$/.test(l) ? [i] : []));
  if (opens.length !== 1) {
    fail(opens.length ? 'more than one worker-report fence' : 'no worker-report fence');
    return { ok: false, status: undefined, fields: {}, errors };
  }
  const close = lines.findIndex((l, i) => i > opens[0] && /^```[ ]*$/.test(l));
  if (close < 0) {
    fail('unclosed worker-report fence');
    return { ok: false, status: undefined, fields: {}, errors };
  }
  if (lines.slice(close + 1).some((l) => l.trim())) fail('text after the closing fence');

  const entries = [];
  for (const line of lines.slice(opens[0] + 1, close)) {
    const m = line.match(/^([^\s:]+):(?: (.*))?$/);
    if (!m) { fail(`not a "name: value" line: ${line}`); continue; }
    const value = (m[2] ?? '').trim();
    if (!value) fail(`empty value for ${m[1]}`);
    entries.push([m[1], value]);
  }
  const names = entries.map(([n]) => n);
  const mark = errors.length;
  for (const n of new Set(names)) if (!FIELDS.includes(n)) fail(`unknown field ${n}`);
  const runs = names.filter((n) => FIELDS.includes(n)).filter((n, i, a) => n !== a[i - 1]);
  for (const n of FIELDS) {
    const count = names.filter((x) => x === n).length;
    if (!count) fail(`missing field ${n}`);
    else if (!MULTI.includes(n) && count > 1) fail(`repeated field ${n}`);
    else if (MULTI.includes(n) && runs.filter((x) => x === n).length > 1) fail(`split field ${n}`);
  }
  if (errors.length === mark && runs.join() !== FIELDS.join()) fail('fields out of order');

  const vals = (n) => entries.filter(([k]) => k === n).map(([, v]) => v);
  const one = (n) => vals(n)[0];
  const fields = {};
  for (const n of FIELDS) if (vals(n).length) fields[n] = MULTI.includes(n) ? vals(n) : one(n);
  const status = one('status');
  if (status !== undefined && !STATUSES.includes(status)) fail(`bad status: ${status}`);

  const files = vals('files_changed');
  if (files.includes('none')) {
    if (files.length > 1) fail('files_changed none mixed with other lines');
  } else for (const f of files) {
    const i = f.indexOf(' - ');
    if (i < 0 || !f.slice(0, i).trim() || !f.slice(i + 3).trim()) fail(`bad files_changed line: ${f}`);
  }

  const validation = vals('validation');
  const commands = [];
  if (validation.includes('none')) {
    if (validation.length > 1) fail('validation none mixed with other lines');
  } else {
    for (const v of validation) {
      const c = parseValidation(v);
      if (typeof c === 'string') fail(c); else commands.push(c);
    }
  }

  const skills = one('skill_resolution');
  if (skills && skills !== 'none' && !skills.split(',').every((s) => /^[\w:.-]+$/.test(s.trim()))) fail(`bad skill_resolution: ${skills}`);
  const handoff = one('handoff');
  if (handoff && handoff !== 'none' && !handoff.startsWith('done ')) fail(`bad handoff: ${handoff}`);

  if (STATUSES.includes(status)) {
    const done = status === 'DONE' || status === 'DONE_WITH_CONCERNS';
    const blocked = status === 'BLOCKED' || status === 'NEEDS_CONTEXT';
    if (validation.includes('none') && !blocked) fail(`${status} cannot report validation: none`);
    if (done && commands.some((c) => c.marker === 'FAIL')) fail(`${status} has a FAIL line`);
    if (done && one('questions') !== 'none') fail(`${status} needs questions: none`);
    if (done && handoff !== 'none') fail(`${status} needs handoff: none`);
    if (status === 'DONE_WITH_CONCERNS' && one('risks') === 'none') fail('DONE_WITH_CONCERNS needs its concern in risks');
    if (status === 'PARTIAL' && handoff === 'none') fail('PARTIAL needs a handoff');
    if (blocked && one('questions') === 'none') fail(`${status} needs questions`);
  }
  if (knownFailures) {
    for (const c of commands) if (c.marker === 'KNOWN_FAIL' && !knownFailures.includes(c.command)) fail(`KNOWN_FAIL command not in knownFailures: ${c.command}`);
  }
  return { ok: errors.length === 0, status, fields: { ...fields, commands }, errors };
}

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

test('worker.md template field names, in order, equal FIELDS', () => {
  assert.deepEqual(template().map((l) => l.match(/^([a-z_]+):/)?.[1]), FIELDS);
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

test('WORKER_REPORT_FILE report parses', { skip: !process.env.WORKER_REPORT_FILE }, () => {
  const r = parseReport(readFileSync(process.env.WORKER_REPORT_FILE, 'utf8'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  console.log(`status: ${r.status}`);
});
