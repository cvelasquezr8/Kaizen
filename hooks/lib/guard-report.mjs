#!/usr/bin/env node
// Graduation report for the guard hooks: reads logs/guards.jsonl (written by guard-core) and prints, per guard, the
// would-deny count, the distinct sessions, hatch and allowlist uses, the verdicts per rule and the last 10
// would-deny lines. Only fixed fields are printed, with control characters collapsed, so no command text can appear.
// Usage: node guard-report.mjs
// Exit: 0 report printed, 3 no data (missing, empty or no readable entry) or the log could not be read.
// KAIZEN_GUARD_HOME replaces ~/.claude/kaizen (tests only).
import fs from 'node:fs';
import path from 'node:path';
import { guardHome } from './guard-core.mjs';

const LAST = 10;
const text = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160);
const isEntry = (e) => e && typeof e === 'object' && ['guard', 'rule', 'verdict', 'session'].every((k) => typeof e[k] === 'string');

const file = path.join(guardHome(), 'logs', 'guards.jsonl');
let raw = '';
try {
  raw = fs.readFileSync(file, 'utf8');
} catch (e) {
  if (e.code !== 'ENOENT') {
    console.error(`guard-report: cannot read ${file}: ${e.message}`);
  }
}

const entries = [];
let skipped = 0;
for (const line of raw.split('\n').filter((l) => l.trim())) {
  let e;
  try { e = JSON.parse(line); } catch { /* counted below */ }
  if (isEntry(e)) entries.push(e); else skipped++;
}
if (!entries.length) {
  console.log('no data');
  process.exit(3);
}

const guards = new Map();
for (const e of entries) {
  if (!guards.has(e.guard)) guards.set(e.guard, []);
  guards.get(e.guard).push(e);
}
console.log(`log: ${file}`);
console.log(`sessions: ${new Set(entries.map((e) => e.session)).size}`);
if (skipped) console.log(`skipped lines: ${skipped}`);
for (const name of [...guards.keys()].sort()) {
  const list = guards.get(name);
  const wouldDeny = list.filter((e) => e.verdict === 'would-deny');
  console.log(`guard ${text(name)}`);
  console.log(`  would-deny: ${wouldDeny.length}`);
  console.log(`  sessions: ${new Set(list.map((e) => e.session)).size}`);
  console.log(`  hatch uses: ${list.filter((e) => e.hatch).length}`);
  console.log(`  allowlist uses: ${list.filter((e) => e.allowlist).length}`);
  const rules = new Map();
  for (const e of list) {
    const counts = rules.get(e.rule) ?? new Map();
    counts.set(e.verdict, (counts.get(e.verdict) ?? 0) + 1);
    rules.set(e.rule, counts);
  }
  for (const rule of [...rules.keys()].sort()) {
    const counts = [...rules.get(rule)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([v, n]) => `${text(v)} ${n}`);
    console.log(`  rule ${text(rule)}: ${counts.join(', ')}`);
  }
  if (wouldDeny.length) console.log('  last would-deny:');
  for (const e of wouldDeny.slice(-LAST)) {
    const token = e.tokenClass ? ` token=${text(e.tokenClass)}` : '';
    console.log(`    ${text(e.time)} rule=${text(e.rule)} caller=${text(e.caller)} session=${text(e.session)}${token} reason: ${text(e.reason)}`);
  }
}
