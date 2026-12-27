// Item metrics report: reads the item ledger and every session it lists, writes <item>/METRICS-REPORT.md.
// Section order and names follow templates/metrics-report.md. Usage: node metrics.mjs report <itemDir> [--close] [--plan <plan.md>].
import fs from 'node:fs';
import path from 'node:path';
import { readSession, loadConfig, untaggedLines } from './session.mjs';
import { readLedger, actualWallMs, MEASURE_FIELDS } from './ledger.mjs';
import { taskScores, firstPassYield } from './score.mjs';
import { home as defaultJudgeHome } from '../judge/judge.mjs';
import { errorPct, calibrationRows, percentile, dur } from './estimate.mjs';
import { findingStats, formatFindings } from './findings.mjs';
import { runStats, formatRuns } from './runs.mjs';
import { signalsOf } from '../compliance/compliance.mjs';
import { scan, section, tablesIn } from '../plan-lint/plan-lint.mjs';
import { plain } from '../../hooks/lib/board-rows.mjs';
import { parseWorkerSetting, isInlineRow } from './worker-setting.mjs';

const TOKENS = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'];
const JUDGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const num = (n) => n.toLocaleString('en-US');
const money = (n) => (n === null ? 'n/a' : `$${n.toFixed(2)}`.replace('$-0.00', '$0.00'));
const pct = (n) => `${n.toFixed(1)}%`;
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
// Cells come from ledger and log text: a pipe must not split a column.
const cell = (v) => String(v).replace(/\|/g, '\\|');
const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n');

// Sum of agent-like entries; cost is null when any part is unpriced.
function sum(items) {
  const s = { agents: items.length, responses: 0, tokens: Object.fromEntries(TOKENS.map((f) => [f, 0])), cost: 0 };
  for (const i of items) {
    s.responses += i.responses;
    for (const f of TOKENS) s.tokens[f] += i.tokens[f];
    s.cost = s.cost === null || i.cost === null ? null : s.cost + i.cost;
  }
  return s;
}
const share = (cost, total) => (cost === null || total === null || total === 0 ? 'n/a' : pct((cost / total) * 100));
const tokenCells = (s) => [s.responses, ...TOKENS.map((f) => num(s.tokens[f]))];
const allTokens = (s) => TOKENS.reduce((n, f) => n + s.tokens[f], 0);
const taskRound = (a) => `${a.task}\n${a.round ?? '-'}`;

// Groups agents by a string key and returns [key, sum] sorted by the key list's own order.
function groupBy(agents, keyOf, compare) {
  const g = new Map();
  for (const a of agents) g.set(keyOf(a), [...(g.get(keyOf(a)) ?? []), a]);
  return [...g].sort(([a], [b]) => compare(a, b)).map(([k, v]) => [k, sum(v)]);
}

// The settings the worker agents ran with, distinct and sorted. The family is the word after `claude-` in the model id;
// an agent with no response has no model, so it shows nothing.
const observed = (agents) => [...new Set(agents.filter((a) => a.role === 'worker')
  .flatMap((a) => a.models.map((m) => `${/claude-([a-z]+)/.exec(m)?.[1] ?? m}/${a.effort ?? '-'}`)))].sort(natural);

// Id and Detail of the live rows of the plan's task table. A plan without one, or with task rows that would not be read,
// is refused: it would pass with tasks left unchecked.
function planTasks(file) {
  const refuse = (what) => { throw new Error(`${what}: ${file}`); };
  const s = scan(fs.readFileSync(file, 'utf8'));
  const heading = /^##\s+Tasks\b/i;
  if (s.lines.filter((l, i) => !s.fenced[i] && heading.test(l)).length > 1) refuse('two headings start with ## Tasks');
  const sec = section(s, heading);
  const tables = sec ? tablesIn(s, sec.from, sec.to) : [];
  const [t, ...others] = tables;
  const col = (table, ...names) => table.names.findIndex((n) => names.includes(n));
  if (!t || col(t, 'task', 'id') < 0) refuse('no task table under ## Tasks');
  if (others.some((o) => col(o, 'task', 'id') >= 0 && col(o, 'state', 'status') >= 0)) refuse('a second task table under ## Tasks');
  // A header, its delimiter and its rows. Any other line that starts with a pipe is a row no table holds.
  const inTable = new Set(tables.flatMap((x) => Array.from({ length: x.rows.length + 2 }, (_, k) => x.at + k)));
  if (s.lines.some((l, i) => i >= sec.from && i < sec.to && !s.fenced[i] && !inTable.has(i) && l.trim().startsWith('|'))) {
    refuse('table rows outside the first table under ## Tasks');
  }
  const [id, state, detail] = [col(t, 'task', 'id'), col(t, 'state', 'status'), col(t, 'detail')];
  return t.rows.filter((r) => !/^dropped/i.test(plain(r.cells[state] ?? '')))
    .map((r) => ({ id: plain(r.cells[id] ?? '').split(/\s+/)[0], detail: r.cells[detail] ?? '' }))
    .filter((r) => !isInlineRow(r.detail));
}

// Each live task against what its worker agents ran with. Agents of a task the plan does not list are not looked at.
// Sessions that were not found, and agents whose role or model is unknown, may hide a worker: both are counted, and leave
// the verdict as it is.
function checkSettings(tasks, agents, notFound) {
  const problems = tasks.flatMap(({ id, detail }) => {
    const declared = parseWorkerSetting(detail);
    if (!declared?.ok) return [`setting undeclared ${id}: ${declared ? 'unreadable' : 'no'} worker setting`];
    const mine = agents.filter((a) => a.task === id);
    if (!observed(mine).length) return [`setting unobserved ${id}: no worker agent`];
    return [...new Set(mine.map((a) => a.round))].sort((a, b) => a - b).flatMap((round) => observed(mine.filter((a) => a.round === round))
      .filter((setting) => !declared.settings.includes(setting))
      .map((setting) => `setting mismatch ${id} r${round}: declared ${declared.settings.join(',')}, observed ${setting}`));
  });
  const ok = problems.length === 0;
  const ids = new Set(tasks.map((t) => t.id));
  const unknown = agents.filter((a) => a.role === 'unknown' || (a.role === 'worker' && ids.has(a.task) && !a.models.length)).length;
  const notes = [
    ...(notFound ? [`setting not seen: ${notFound} sessions of the ledger were not found`] : []),
    ...(unknown ? [`setting not known: ${unknown} agents have no role, tag or model`] : []),
  ];
  return { ok, lines: [...problems, ...notes, ok ? `setting OK ${tasks.length} tasks` : `setting FAIL ${problems.length} problems`] };
}

// [line number, parsed row] of every readable ledger line; readLedger drops the line numbers of valid rows.
function ledgerLines(itemDir) {
  let raw;
  try { raw = fs.readFileSync(path.join(itemDir, 'metrics', 'ledger.jsonl'), 'utf8'); } catch { return []; }
  return raw.replace(/^\uFEFF/, '').split(/\r?\n/).flatMap((l, i) => { try { return [[i + 1, JSON.parse(l)]]; } catch { return []; } });
}

// Lesson coverage of the tasks that had a signal, and what the measures could not read, per field and reason. The latest
// lesson and measure row of a task is the one that counts.
function coverage(rows, yieldLine) {
  const latest = (kind) => new Map(rows.filter((r) => r.kind === kind).map((r) => [r.task, r]));
  const lessons = latest('lesson');
  const signalled = [...new Set(rows.map((r) => r.task).filter((t) => t !== undefined))].filter((t) => signalsOf(rows, t).length);
  const forms = signalled.map((t) => lessons.get(t)?.note.split(':')[0]);
  const count = (...wanted) => forms.filter((f) => wanted.includes(f)).length;
  const covered = count('kaizen', 'project');
  const dropped = count('dropped');
  const ofSignalled = (n) => pct((n / signalled.length) * 100);
  const measures = [...latest('measure').values()];
  const nulls = MEASURE_FIELDS.flatMap((field) => {
    // A reason is free text: one line, so that it cannot open a heading or a row.
    const why = measures.filter((m) => m[field] === null).map((m) => m.reasons[field].replace(/\s+/g, ' ').trim());
    if (!why.length) return [];
    const reasons = [...new Set(why)].sort(natural).map((w) => `${cell(w)} x${why.filter((x) => x === w).length}`);
    return [`${field}: ${why.length} null (${reasons.join(', ')})`];
  });
  const share = signalled.length
    ? `${covered}/${signalled.length} (${ofSignalled(covered)}), dropped ${dropped} (${ofSignalled(dropped)})`
    : 'n/a';
  return [`Lesson coverage of signals: ${share}`, yieldLine, `Tasks measured: ${measures.length}`, ...nulls];
}

// Last value per task from the judge score table; only called at item close.
function readJudge(judgeHome, name) {
  if (!JUDGE_NAME.test(name) || name.includes('..')) throw new Error(`invalid judge item name: ${name}`);
  let text;
  try { text = fs.readFileSync(path.join(judgeHome, 'scores', `${name}.md`), 'utf8'); } catch { return null; }
  const scores = new Map();
  for (const line of text.split(/\r?\n/)) {
    const c = line.split('|').map((x) => x.trim());
    if (line.startsWith('|') && c.length === 6 && !Number.isNaN(Date.parse(c[1]))) scores.set(c[2], c[4]);
  }
  return scores;
}

export async function buildReport(itemDir, { close = false, judgeItem, claudeHome, configPath, judgeHome, out, plan } = {}) {
  if (!fs.statSync(itemDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`item folder not found: ${itemDir}`);
  const config = loadConfig(configPath);
  const itemName = path.basename(path.resolve(itemDir));
  // Read before the sessions, so that a bad plan fails at once and writes nothing.
  const planned = plan === undefined ? null : planTasks(plan);
  const { rows, errors } = readLedger(itemDir, { strict: true });

  // A later tag row for the same agent wins, as in the session reader's overrides.
  const overrides = Object.fromEntries(rows.filter((r) => r.kind === 'tag').map((r) => [r.agent, { task: r.task, round: r.round }]));
  const ids = [...new Set(rows.filter((r) => r.kind === 'session').map((r) => r.id))];
  const sessions = [];
  const missing = [];
  for (const id of ids) {
    try { sessions.push(await readSession(id, { claudeHome, configPath, overrides })); } catch (e) { missing.push({ id, message: e.message }); }
  }

  const agents = sessions.flatMap((s) => s.agents);
  const total = sum(agents);
  // Claude Code's figure only covers sessions with a cost-state; the others are listed apart, never netted against it.
  const withState = sessions.filter((s) => s.costState);
  const afterOf = (s) => s.costCheck.reduce((n, c) => n + c.after_cost_state, 0);
  const after = sessions.reduce((n, s) => n + afterOf(s), 0);
  const reported = withState.length ? withState.reduce((n, s) => n + s.costState.totalCostUSD, 0) : null;
  const unattributed = withState.length === 0 || withState.some((s) => s.total.cost === null) ? null
    : withState.reduce((n, s) => n + s.costState.totalCostUSD - (s.total.cost - afterOf(s)), 0);
  const noState = sessions.filter((s) => !s.costState);
  const noStateCost = noState.some((s) => s.total.cost === null) ? null : noState.reduce((n, s) => n + s.total.cost, 0);
  const unpriced = [...new Set(sessions.flatMap((s) => s.unpriced.map((u) => u.model)))];
  const roles = groupBy(agents, (a) => a.role, natural);
  const tasks = groupBy(agents, (a) => a.task, natural);
  const setting = planned && checkSettings(planned, agents, missing.length);
  
  const scores = taskScores(rows, config.score);
  const judge = close ? readJudge(judgeHome ?? defaultJudgeHome(), judgeItem ?? itemName) : null;
  const judgeCell = (task) => (!close ? 'hidden until close' : judge?.get(task) ?? 'no scores');
  const yieldValue = firstPassYield(rows);
  const yieldLine = `First-pass yield: ${yieldValue === null ? 'n/a' : pct(yieldValue * 100)}`;
  const top = (groups, name) => table([name, 'Tokens', 'Cost', 'Share'],
    [...groups].sort(([, a], [, b]) => (b.cost ?? -1) - (a.cost ?? -1)).slice(0, 5).map(([k, s]) => [k, num(allTokens(s)), money(s.cost), share(s.cost, total.cost)]));

  const auditRows = rows.filter((r) => r.kind === 'audit');
  const auditors = [...new Set(auditRows.map((r) => r.auditor))].map((a) => {
    const mine = auditRows.filter((r) => r.auditor === a);
    const known = mine.filter((r) => r.found_confirmed !== undefined);
    const found = known.reduce((n, r) => n + r.found_confirmed, 0);
    const unknown = mine.length - known.length;
    const role = Object.hasOwn(config.auditor_roles ?? {}, a) ? config.auditor_roles[a] : null;
    const cost = roles.find(([r]) => r === role)?.[1].cost ?? null;
    const foundCell = known.length === 0 ? 'n/a' : `${found}${unknown ? ` (${unknown} unknown)` : ''}`;
    return [a, mine.length, foundCell, money(cost), cost === null || unknown || !found ? 'n/a' : money(cost / found)];
  });
  const knownAuditors = Object.keys(config.auditor_roles ?? {});
  const unknownAuditors = ledgerLines(itemDir).filter(([, r]) => r.kind === 'audit' && !knownAuditors.includes(r.auditor))
    .map(([line, r]) => `unknown auditor "${r.auditor}" on line ${line}`);
  const roundNumbers = [...new Set([...agents.map((a) => a.round), ...auditRows.map((r) => r.round)].filter((n) => n !== null))].sort((a, b) => a - b);
  const perRound = roundNumbers.map((n) => {
    const s = sum(agents.filter((a) => a.round === n));
    // Confirmed per round reuses the score rule on that round's audit rows only.
    const confirmed = taskScores(auditRows.filter((r) => r.round === n), config.score).reduce((x, t) => x + t.confirmed, 0);
    return [n, s.agents, money(s.cost), confirmed];
  });

  // Estimate vs actual: actual active time is the sum of the task's known durations; backfilled rows never calibrate.
  const durations = sessions.flatMap((s) => s.durations);
  const taskRows = rows.filter((r) => r.kind === 'task').sort((a, b) => natural(a.task, b.task));
  const lifecycle = rows.filter((r) => r.kind === 'task' || r.kind === 'close');
  const real = new Set(calibrationRows(lifecycle));
  const backfilledTasks = new Set(lifecycle.filter((r) => !real.has(r)).map((r) => r.task));
  const estimateRows = taskRows.map((r) => {
    const known = durations.filter((d) => d.task === r.task && d.activeMs !== null).map((d) => d.activeMs);
    const actual = known.length ? known.reduce((a, b) => a + b, 0) : null;
    const estimate = r.estimate?.activeMs ?? null;
    const error = estimate === null || actual === null ? null : errorPct(estimate, actual);
    // Wall time reads the ledger alone, so it needs no transcript.
    const close = rows.find((x) => x.kind === 'close' && x.task === r.task);
    const wallEstimate = r.estimate?.wallMs ?? null;
    const wallActual = close ? actualWallMs(rows, close) : null;
    const wallError = wallEstimate === null || wallActual === null ? null : errorPct(wallEstimate, wallActual);
    return { task: r.task, type: r.type, estimate, actual, error, wallEstimate, wallActual, wallError };
  });
  const errorsByType = new Map();
  for (const e of estimateRows.filter((x) => x.error !== null && !backfilledTasks.has(x.task))) errorsByType.set(e.type, [...(errorsByType.get(e.type) ?? []), Math.abs(e.error)]);
  const calibration = [...errorsByType].sort(([a], [b]) => natural(a, b)).map(([type, errs]) => [type, `${percentile(errs, 0.5)}%`, errs.length]);

  const w = config.score;
  // Skipped without run rows, so a ledger that never used them does not depend on the reaction table.
  const runs = rows.some((r) => ['launch', 'quota', 'escalation'].includes(r.kind)) ? runStats(rows, errors, config) : null;
  const md = [
    `# Metrics report: ${itemName}`,
    `Generated: ${new Date().toISOString()}`,
    `Prices: ${config.prices_source}`,
    `Sessions: ${ids.length}`,
    '',
    '## Totals',
    table(['Responses', 'Input', 'Output', 'Cache read', 'Cache write 5m', 'Cache write 1h'], [tokenCells(total)]),
    '',
    `Total cost: ${money(total.cost)} (Claude Code reported ${money(reported)}, unattributed ${money(unattributed)})${after > 0 ? ` after its last snapshot: ${money(after)}` : ''}${noState.length ? ` no cost-state: ${noState.length} session(s), ${money(noStateCost)}` : ''}`,
    ...(unpriced.length ? ['', `Unpriced models (cost n/a): ${unpriced.join(', ')}`] : []),
    '',
    '## Per session',
    table(['Session', 'Responses', 'Input', 'Output', 'Cache read', 'Cache write 5m', 'Cache write 1h', 'Cost', 'Claude Code reported'],
      sessions.map((s) => [s.session, ...tokenCells(s.total), money(s.total.cost), money(s.costState?.totalCostUSD ?? null)])),
    '',
    '## Per role',
    table(['Role', 'Agents', 'Responses', 'Input', 'Output', 'Cache read', 'Cache write 5m', 'Cache write 1h', 'Cost', 'Share'],
      roles.map(([r, s]) => [r, s.agents, ...tokenCells(s), money(s.cost), share(s.cost, total.cost)])),
    '',
    '## Per task and round',
    table(['Task', 'Round', 'Agents', 'Responses', 'Input', 'Output', 'Cache read', 'Cache write 5m', 'Cache write 1h', 'Cost', 'Share', 'Setting'],
      groupBy(agents, taskRound, (a, b) => natural(a, b)).map(([k, s]) => {
        const [task, round] = k.split('\n');
        return [task, round, s.agents, ...tokenCells(s), money(s.cost), share(s.cost, total.cost), observed(agents.filter((a) => taskRound(a) === k)).join(',') || '-'];
      })),
    ...(untaggedLines(agents).length ? ['', ...untaggedLines(agents)] : []),
    ...(setting ? ['', '## Worker setting', ...setting.lines] : []),
    '',
    '## Estimate vs actual',
    ...(estimateRows.length === 0 ? ['No task rows.'] : [
      table(['Task', 'Type', 'Estimate active', 'Actual active', 'Error', 'Estimate wall', 'Actual wall', 'Wall error'],
        estimateRows.map((e) => [e.task, e.type, e.estimate === null ? 'no estimate' : dur(e.estimate), e.actual === null ? 'n/a' : dur(e.actual),
          e.estimate === null ? 'no estimate' : e.error === null ? 'n/a' : `${e.error}%`,
          e.wallEstimate === null ? 'no estimate' : dur(e.wallEstimate), e.wallActual === null ? 'n/a' : dur(e.wallActual),
          e.wallEstimate === null ? 'no estimate' : e.wallError === null ? 'n/a' : `${e.wallError}%`])),
      '',
      ...(calibration.length ? [table(['Type', 'Median absolute error', 'Tasks'], calibration)] : ['No calibration data.']),
    ]),
    '',
    '## Codex',
    table(['Task', 'Round', 'Tokens', 'Model', 'Account', 'Cost'],
      rows.filter((r) => r.kind === 'codex').map((r) => [r.task, r.round, num(r.tokens), r.model ?? 'n/a', r.account ?? 'n/a', 'n/a'])),
    '',
    '## Quality per task',
    table(['Task', 'Confirmed', 'Rounds', 'Escaped', 'Score', 'RED', 'GREEN', 'Tests added', 'Judge'],
      scores.map((s) => [s.task, s.confirmed, s.rounds, s.escaped, s.score, s.red ?? 'n/a', s.green ?? 'n/a', s.tests_added ?? 'n/a', judgeCell(s.task)])),
    ...(close && judge === null ? ['', 'judge: no scores'] : []),
    '',
    '## First-pass yield',
    'Tasks with 0 confirmed findings in round 1 / tasks audited in round 1.',
    '',
    yieldLine,
    '',
    '## Metrics coverage',
    ...coverage(rows, yieldLine),
    '',
    '## Where tokens went',
    top(roles, 'Role'),
    '',
    top(tasks, 'Task'),
    '',
    '## Which steps paid off',
    table(['Auditor', 'Audit rows', 'Confirmed found', 'Claude cost', 'Cost per confirmed'], auditors),
    '',
    table(['Round', 'Agents', 'Cost', 'Confirmed'], perRound),
    '',
    ...(rows.some((r) => r.kind === 'finding') ? ['## Findings', formatFindings(findingStats(rows, errors)), ''] : []),
    ...(runs === null ? [] : ['## Runs', formatRuns(runs), '']),
    '## Score formula',
    `Score = ${w.start} - ${w.per_confirmed} x confirmed - ${w.per_extra_round} x (rounds - 1) - ${w.per_escaped} x escaped, never below ${w.floor}. Weights come from config.json.`,
    ...(missing.length ? ['', '## Missing sessions', ...missing.map((m) => `- ${m.id}: ${m.message}`)] : []),
    ...(errors.length || unknownAuditors.length ? ['', '## Ledger problems', ...errors.map((e) => `- line ${e.line}: ${e.message}`), ...unknownAuditors.map((m) => `- ${m}`)] : []),
    '',
  ].join('\n');

  const file = out ?? path.join(itemDir, 'METRICS-REPORT.md');
  fs.writeFileSync(file, md);
  return { markdown: md, file, setting };
}
