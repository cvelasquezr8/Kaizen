// Per-finding records of the item ledger: counts, per-auditor rates, repeats and the derived audit rows.
// Usage: node metrics.mjs findings <item-dir> [--task <id>] [--round <n>] [--json] [--record]
import fs from 'node:fs';
import path from 'node:path';
import { readLedger, recordMany, normalize } from './ledger.mjs';
import { loadConfig } from './session.mjs';

const OUTCOMES = ['RESOLVED', 'OPEN', 'PARKED', 'INTENTIONAL', 'IRRELEVANT'];
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const cell = (v) => String(v).replace(/\|/g, '\\|');
const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n');
const refuse = (m) => Object.assign(new Error(String(m).replace(/\s+/g, ' ')), { code: 'REFUSED' });
const entriesOf = (f) => f.sources.split(',');
const auditorOf = (entry) => entry.slice(0, entry.indexOf(':'));
const tally = (list) => {
  const n = (v) => list.filter((f) => f.verdict === v).length;
  return { confirmed: n('CONFIRMED'), refuted: n('REFUTED'), unproven: n('UNPROVEN'), unverified: n('UNVERIFIED') };
};
// D4: refuted over every finding the auditor had judged; null when none was judged.
const falseRate = ({ confirmed, refuted, unproven }) => (confirmed + refuted + unproven === 0 ? null : refuted / (confirmed + refuted + unproven));
const sameWhere = (w) => w.trim().toLowerCase().replaceAll('\\', '/');
// Adds to the list of a key in place: copying the list for each row makes a large group slow.
const addTo = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };

// rows and errors come from readLedger; task and round narrow the finding rows. Never merges findings: the recorded map decides.
export function findingStats(rows, errors, { task, round } = {}) {
  const latest = new Map();
  for (const r of rows) if (r.kind === 'finding') latest.set(`${r.task}\n${r.round}\n${r.id}`, r);
  const list = [...latest.values()].filter((f) => (task === undefined || f.task === task) && (round === undefined || f.round === round));
  const out = { groups: [], auditors: [], repeats: [], warnings: [], problems: errors.map((e) => `ledger line ${e.line}: ${e.message}`) };
  if (!list.length) return out;

  const byGroup = new Map();
  for (const f of list) addTo(byGroup, `${f.task}\n${f.round}`, f);
  const groups = [...byGroup.values()].sort((a, b) => natural(a[0].task, b[0].task) || a[0].round - b[0].round);
  for (const g of groups) {
    const { task: t, round: r } = g[0];
    const outcomes = {};
    for (const o of [...OUTCOMES, 'none']) {
      const n = g.filter((f) => (f.outcome ?? 'none') === o).length;
      if (n) outcomes[o] = n;
    }
    out.groups.push({ task: t, round: r, reported: g.reduce((n, f) => n + entriesOf(f).length, 0), unique: g.length, ...tally(g), outcomes });

    const owners = new Map();
    const wheres = new Map();
    for (const f of g) {
      for (const e of entriesOf(f)) addTo(owners, e, f.id);
      if (f.where !== undefined) addTo(wheres, sameWhere(f.where), f.id);
    }
    for (const [e, ids] of owners) if (ids.length > 1) out.problems.push(`${t} r${r}: ${e} listed ${ids.length} times (${ids.join(', ')})`);
    for (const [w, ids] of wheres) if (ids.length > 1) out.warnings.push(`${t} r${r}: ${ids.join(' and ')} share where "${w}"`);
  }

  const names = [...new Set(list.flatMap((f) => entriesOf(f).map(auditorOf)))].sort(natural);
  out.auditors = names.map((auditor) => {
    const mine = list.filter((f) => entriesOf(f).some((e) => auditorOf(e) === auditor));
    const t = tally(mine);
    return { auditor, reported: list.reduce((n, f) => n + entriesOf(f).filter((e) => auditorOf(e) === auditor).length, 0), unique: mine.length, ...t, falseRate: falseRate(t) };
  });

  const rounds = new Map();
  for (const f of list) if (f.verdict === 'CONFIRMED') addTo(rounds, `${f.task}\n${f.id}`, f.round);
  for (const [k, rs] of rounds) if (rs.length > 1) out.repeats.push({ task: k.split('\n')[0], id: k.split('\n')[1], rounds: rs.sort((a, b) => a - b) });
  out.repeats.sort((a, b) => natural(a.task, b.task) || natural(a.id, b.id));
  return out;
}

export function formatFindings(s) {
  const pct = (r) => (r === null ? 'n/a' : `${(r * 100).toFixed(1)}%`);
  const list = (name, items) => [`${name}: ${items.length}`, ...items.map((i) => `- ${i}`)];
  if (!s.groups.length) return s.problems.length ? ['no finding rows', ...list('problems', s.problems)].join('\n') : 'no finding rows';
  return [
    ...s.groups.flatMap((g) => [
      `${g.task} r${g.round}: ${g.reported} reported, ${g.unique} unique, ${g.confirmed} confirmed, ${g.refuted} refuted, ${g.unproven} unproven, ${g.unverified} unverified`,
      `outcomes: ${Object.entries(g.outcomes).map(([o, n]) => `${o} ${n}`).join(', ')}`,
    ]),
    '',
    table(['Auditor', 'Reported', 'Unique', 'Confirmed', 'Refuted', 'Unproven', 'Unverified', 'False rate'],
      s.auditors.map((a) => [a.auditor, a.reported, a.unique, a.confirmed, a.refuted, a.unproven, a.unverified, pct(a.falseRate)])),
    '',
    ...list('repeats', s.repeats.map((r) => `${r.task} ${r.id} rounds ${r.rounds.join(',')}`)),
    ...list('warnings', s.warnings),
    ...list('problems', s.problems),
  ].join('\n');
}

// The panel reports, one critic or one per lens: their audit row is recorded by hand, as the judges method orders, so none is
// derived from findings and none is compared with them.
export const HAND_RECORDED = ['critic', 'panel'];

// The audit rows the findings of one task and round imply: one per configured auditor with entries, then the verifier.
export function derivedRows(s, config = loadConfig()) {
  const [g] = s.groups;
  const base = { task: g.task, round: g.round };
  const perAuditor = Object.keys(config.auditor_roles ?? {}).filter((a) => a !== 'verifier' && !HAND_RECORDED.includes(a))
    .map((a) => s.auditors.find((x) => x.auditor === a)).filter(Boolean)
    .map((a) => ({ ...base, auditor: a.auditor, reported: a.reported, unique: a.unique, confirmed: a.confirmed, refuted: a.refuted, unproven: a.unproven, found_confirmed: a.confirmed }));
  const verifier = { ...base, auditor: 'verifier', reported: g.reported, unique: g.unique, confirmed: g.confirmed, refuted: g.refuted, unproven: g.unproven };
  return [...perAuditor, verifier].map((r) => normalize('audit', r));
}

// What two audit rows are compared by: not when they were written, nor by whom, nor whether that was after the work.
const strip = ({ kind, time, by, backfilled, ...r }) => JSON.stringify(r);

// One lock: re-read, check, append what is missing. Rows written by a cut-off run are completed, never repeated.
function recordDerived(itemDir, task, round) {
  let resumed = 0;
  let already = false;
  const written = recordMany(itemDir, 'audit', ({ rows, errors }) => {
    if (errors.length) throw refuse(`ledger has ${errors.length} error line(s), fix them first`);
    const s = findingStats(rows, errors, { task, round });
    if (!s.groups.length) throw refuse(`no finding rows for ${task} round ${round}`);
    if (s.problems.length) throw refuse(`${task} round ${round} has problems: ${s.problems.join('; ')}`);
    const wanted = derivedRows(s, loadConfig());
    const have = rows.filter((r) => r.kind === 'audit' && r.task === task && r.round === round);
    if (have.length > wanted.length || !have.every((r, i) => strip(r) === JSON.stringify(wanted[i]))) {
      throw refuse(`audit rows differ from the finding rows for ${task} round ${round}: ${have.map((r) => `${r.auditor} ${r.reported}/${r.unique}/${r.confirmed}/${r.refuted}/${r.unproven}`).join(', ')}`);
    }
    resumed = have.length;
    already = have.length === wanted.length;
    return wanted.slice(have.length);
  });
  console.log(`recorded ${written.length} audit rows${already ? ' (already recorded)' : resumed ? ` (resumed after ${resumed})` : ''}`);
  return 0;
}

export function run(itemDir, { task, round, json = false, record = false } = {}) {
  try {
    if (record) {
      // A missing ledger is refused here, before the lock would create the folder.
      if (fs.statSync(path.join(itemDir, 'metrics', 'ledger.jsonl'), { throwIfNoEntry: false }) === undefined) throw refuse(`no finding rows for ${task} round ${round}`);
      return recordDerived(itemDir, task, round);
    }
    const { rows, errors } = readLedger(itemDir, { strict: true });
    const s = findingStats(rows, errors, { task, round });
    console.log(json ? JSON.stringify(s, null, 2) : formatFindings(s));
    return s.problems.length ? 2 : 0;
  } catch (e) {
    console.error(`findings: ${String(e.message).replace(/\s+/g, ' ')}`);
    return e.code === 'REFUSED' ? 2 : 1;
  }
}
