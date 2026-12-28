// Quality score per task and first-pass yield, from ledger rows (see ledger.mjs).
// Weights are a parameter: { start, per_confirmed, per_extra_round, per_escaped, floor }.

// Per round: the merged verifier row wins over the per-auditor rows (max of those otherwise).
function confirmedByRound(auditRows) {
  const rounds = new Map();
  for (const r of auditRows) {
    const cur = rounds.get(r.round);
    if (r.auditor === 'verifier') rounds.set(r.round, { verifier: r.confirmed });
    else if (!cur) rounds.set(r.round, { max: r.confirmed });
    else if (cur.verifier === undefined) cur.max = Math.max(cur.max ?? 0, r.confirmed);
  }
  return new Map([...rounds].map(([n, c]) => [n, c.verifier ?? c.max]));
}

export function taskScores(rows, weights) {
  const names = new Set(rows.filter((r) => ['audit', 'escaped', 'tdd', 'correction'].includes(r.kind)).map((r) => r.task));
  return [...names].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((name) => {
    const mine = rows.filter((r) => r.task === name);
    const perRound = confirmedByRound(mine.filter((r) => r.kind === 'audit'));
    const confirmed = [...perRound.values()].reduce((a, b) => a + b, 0);
    const rounds = Math.max(1, ...mine.filter((r) => r.kind === 'audit' || r.kind === 'correction').map((r) => r.round));
    const escaped = mine.filter((r) => r.kind === 'escaped').length;
    const tdd = mine.findLast((r) => r.kind === 'tdd');
    const raw = weights.start - weights.per_confirmed * confirmed - weights.per_extra_round * Math.max(0, rounds - 1) - weights.per_escaped * escaped;
    return { task: name, confirmed, rounds, escaped, score: Math.max(weights.floor, raw), red: tdd?.red ?? null, green: tdd?.green ?? null, tests_added: tdd?.tests_added ?? null };
  });
}

// Of the tasks with a round 1 audit row, how many had 0 confirmed findings in it. The two counts are given apart so
// that several ledgers can be added up without mixing tasks that share an id.
export function firstPassCounts(rows) {
  const confirmed = [...new Set(rows.filter((r) => r.kind === 'audit' && r.round === 1).map((r) => r.task))]
    .map((name) => confirmedByRound(rows.filter((r) => r.kind === 'audit' && r.task === name)).get(1));
  return { passed: confirmed.filter((c) => c === 0).length, audited: confirmed.length };
}

export function firstPassYield(rows) {
  const { passed, audited } = firstPassCounts(rows);
  return audited === 0 ? null : passed / audited;
}
