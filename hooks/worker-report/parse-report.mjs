// Parser of the worker-report fence that agents/worker.md (Report) requires at the end of a worker's reply.
//   parseReport(text, { knownFailures }) -> { ok, status, fields, errors }   (errors: every way the report breaks the contract)
//   readSpan(text)                       -> { command, rest } | null          (a leading Markdown code span and the text after it)
// knownFailures is the list of commands the brief allows as KNOWN_FAIL; leave it undefined to skip that check.
export const FIELDS = ['status', 'summary', 'files_changed', 'validation', 'tdd_evidence', 'skill_resolution', 'risks', 'questions', 'scratch', 'handoff'];
// Lines a report may hold once, in this order, right after tdd_evidence.
export const OPTIONAL = ['cause', 'simplify'];
export const STATUSES = ['DONE', 'DONE_WITH_CONCERNS', 'PARTIAL', 'BLOCKED', 'NEEDS_CONTEXT'];
const MARKERS = ['PASS', 'FAIL', 'KNOWN_FAIL'];
const MULTI = ['files_changed', 'validation'];

// A code span at the start of the text follows CommonMark (N backticks, the first later run of exactly N closes it, one padding space
// on each side is dropped). Returns null when the text does not start with a backtick or the span never closes.
export function readSpan(text) {
  const open = text.match(/^`+/);
  if (!open) return null;
  const n = open[0].length;
  const rest = text.slice(n);
  const end = [...rest.matchAll(/`+/g)].find((m) => m[0].length === n)?.index;
  if (end === undefined) return null;
  let command = rest.slice(0, end);
  if (/^ .* $/s.test(command) && command.trim()) command = command.slice(1, -1);
  return { command, rest: rest.slice(end + n) };
}

// validation value: `<marker> <code span>: <observed result>`.
function parseValidation(v) {
  const marker = v.split(' ')[0];
  if (!MARKERS.includes(marker)) return `bad validation marker: ${marker}`;
  const after = v.slice(marker.length + 1);
  const span = readSpan(after);
  if (!span) return after.startsWith('`') ? 'unbalanced backtick span in validation' : 'validation command is not in a code span';
  const { command, rest: tail } = span;
  if (!command.trim()) return 'validation command is empty';
  if (!tail.startsWith(': ') || !tail.slice(2).trim()) return 'validation needs ": <observed result>" after the code span';
  return { marker, command, result: tail.slice(2) };
}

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
  const known = [...FIELDS, ...OPTIONAL];
  for (const n of new Set(names)) if (!known.includes(n)) fail(`unknown field ${n}`);
  const runs = names.filter((n) => known.includes(n)).filter((n, i, a) => n !== a[i - 1]);
  for (const n of FIELDS) {
    const count = names.filter((x) => x === n).length;
    if (!count) fail(`missing field ${n}`);
    else if (!MULTI.includes(n) && count > 1) fail(`repeated field ${n}`);
    else if (MULTI.includes(n) && runs.filter((x) => x === n).length > 1) fail(`split field ${n}`);
  }
  for (const n of OPTIONAL) if (names.filter((x) => x === n).length > 1) fail(`repeated field ${n}`);
  const order = FIELDS.flatMap((n) => (n === 'tdd_evidence' ? [n, ...OPTIONAL.filter((o) => names.includes(o))] : [n]));
  if (errors.length === mark && runs.join() !== order.join()) fail('fields out of order');

  const vals = (n) => entries.filter(([k]) => k === n).map(([, v]) => v);
  const one = (n) => vals(n)[0];
  const fields = {};
  for (const n of known) if (vals(n).length) fields[n] = MULTI.includes(n) ? vals(n) : one(n);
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
