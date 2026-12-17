// Run accounting of one item: launches and retries per task, the reaction table, overdue escalations, quota freshness.
// Usage: node metrics.mjs runs <item-dir> [--task <id>] [--json]
import { readLedger } from './ledger.mjs';
import { loadConfig } from './session.mjs';

const MIN = 60000;
const RUN_KINDS = ['launch', 'quota', 'escalation'];
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const count = (items) => items.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map());
const configError = (m) => new Error(`bad config: ${m}`);

// The reaction table by event. A malformed entry is an error, never skipped: a silent gap would lift a limit.
function reactionTable({ reactions, quotaFreshMs }) {
  if (!Array.isArray(reactions)) throw configError('reactions must be an array');
  if (!Number.isFinite(quotaFreshMs) || quotaFreshMs < 0) throw configError('quotaFreshMs must be a number >= 0');
  const table = new Map();
  reactions.forEach((r, i) => {
    if (typeof r?.event !== 'string' || !r.event) throw configError(`reactions[${i}].event must be text`);
    if (!Number.isInteger(r.retries) || r.retries < 0) throw configError(`reactions[${i}].retries must be an integer >= 0`);
    if (!Number.isFinite(r.escalateAfterMin) || r.escalateAfterMin < 0) throw configError(`reactions[${i}].escalateAfterMin must be a number >= 0`);
    if (table.has(r.event)) throw configError(`reactions lists ${r.event} twice`);
    table.set(r.event, r);
  });
  return table;
}

// rows and errors come from readLedger; task narrows the tasks and their warnings and problems (quota readings are not task-scoped).
// A retry is a launch with an event that the owner did not request; owner-requested launches never count against a cap.
export function runStats(rows, errors, config, { task, now = Date.now() } = {}) {
  const table = reactionTable(config);
  const out = { empty: !rows.some((r) => RUN_KINDS.includes(r.kind)), tasks: [], quota: [], warnings: [], problems: errors.map((e) => `ledger line ${e.line}: ${e.message}`) };
  const closed = new Set(rows.filter((r) => r.kind === 'close').map((r) => r.task));
  const escalated = new Set(rows.filter((r) => r.kind === 'escalation').map((r) => `${r.task}\n${r.event}`));
  const launches = rows.filter((r) => r.kind === 'launch' && (task === undefined || r.task === task));

  for (const t of [...new Set(launches.map((l) => l.task))].sort(natural)) {
    const mine = launches.filter((l) => l.task === t);
    const owner = (l) => l.owner === 'yes';
    const events = [];
    for (const l of mine.filter((x) => x.event)) {
      let e = events.find((x) => x.round === l.round && x.event === l.event);
      if (!e) events.push(e = { round: l.round, event: l.event, retries: 0, ownerRequested: 0, cap: table.get(l.event)?.retries ?? null });
      e[owner(l) ? 'ownerRequested' : 'retries']++;
    }
    events.sort((a, b) => a.round - b.round || natural(a.event, b.event));
    out.tasks.push({
      task: t, launches: mine.length, retries: mine.filter((l) => l.event && !owner(l)).length, ownerRequested: mine.filter(owner).length,
      roles: Object.fromEntries([...count(mine.map((l) => l.role))].sort(([a], [b]) => natural(a, b))), events,
    });

    for (const e of events) if (e.cap !== null && e.retries > e.cap) out.problems.push(`${t} r${e.round} ${e.event}: ${e.retries} retries over cap ${e.cap}`);
    for (const name of [...new Set(events.map((e) => e.event))].sort(natural)) if (!table.has(name)) out.problems.push(`${t}: unknown event ${name}`);

    if (closed.has(t)) continue;
    for (const name of [...new Set(events.filter((e) => e.retries).map((e) => e.event))].sort(natural)) {
      if (!table.has(name) || escalated.has(`${t}\n${name}`)) continue;
      const first = Math.min(...mine.filter((l) => l.event === name && !owner(l)).map((l) => Date.parse(l.time)));
      const limit = table.get(name).escalateAfterMin;
      if (now - first >= limit * MIN) out.warnings.push(`escalate ${t} ${name}: open ${Math.floor((now - first) / MIN)} min, limit ${limit} min`);
    }
  }

  // The latest row per source, account and window; the ledger is append-only, so the last one is the newest.
  const latest = new Map();
  for (const r of rows) if (r.kind === 'quota') latest.set(`${r.source}\n${r.account ?? ''}\n${r.window}`, r);
  out.quota = [...latest.values()]
    .sort((a, b) => natural(a.source, b.source) || natural(a.account ?? '', b.account ?? '') || natural(a.window, b.window))
    .map((r) => {
      const ageMs = r.read_at === 'unknown' ? null : Date.parse(r.time) - Date.parse(r.read_at);
      return { source: r.source, account: r.account ?? null, window: r.window, used: r.used, readAt: r.read_at, ageMs, fresh: ageMs === null ? null : ageMs <= config.quotaFreshMs };
    });
  return out;
}

const quotaLine = (q) => {
  const used = q.used === 'unknown' ? 'used unknown (treat as high)' : `used ${q.used}%`;
  const read = q.ageMs === null ? 'read time unknown (freshness unknown)' : `read ${Math.max(0, Math.floor(q.ageMs / MIN))} min before record (${q.fresh ? 'fresh' : 'stale'})`;
  return `quota ${q.source}${q.account === null ? '' : `/${q.account}`} ${q.window}: ${used}, ${read}`;
};

export function formatRuns(s) {
  const list = (name, items) => [`${name}: ${items.length}`, ...items.map((i) => `- ${i}`)];
  if (s.empty) return ['no run rows', ...(s.problems.length ? list('problems', s.problems) : [])].join('\n');
  return [
    ...s.tasks.flatMap((t) => [
      `${t.task}: ${t.launches} launches, ${t.retries} retries, ${t.ownerRequested} owner-requested`,
      `  roles: ${Object.entries(t.roles).map(([r, n]) => `${r} ${n}`).join(', ')}`,
      ...t.events.map((e) => `  r${e.round} ${e.event}: ${e.retries} retries, ${e.ownerRequested} owner-requested (cap ${e.cap ?? 'n/a'})`),
    ]),
    ...s.quota.map(quotaLine),
    ...list('warnings', s.warnings),
    ...list('problems', s.problems),
  ].join('\n');
}

// config and now are for tests; the CLI reads config.json and the clock.
export function run(itemDir, { task, json = false, config, now } = {}) {
  try {
    const { rows, errors } = readLedger(itemDir, { strict: true });
    const s = runStats(rows, errors, config ?? loadConfig(), { task, now });
    console.log(json ? JSON.stringify(s, null, 2) : formatRuns(s));
    return s.problems.length ? 2 : 0;
  } catch (e) {
    console.error(`runs: ${String(e.message).replace(/\s+/g, ' ')}`);
    return 1;
  }
}
