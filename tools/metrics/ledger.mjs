// Item ledger: <itemDir>/metrics/ledger.jsonl, one JSON row per line, append-only.
// Usage: node ledger.mjs <itemDir> <kind> key=value ...   (exit 0 recorded, 2 refused or bad usage)
// Hidden judge scores have no kind here on purpose: they never enter the ledger.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const refuse = (m) => Object.assign(new Error(String(m).replace(/\s+/g, ' ')), { code: 'REFUSED' });
const text = (k, v) => {
  const s = typeof v === 'number' ? String(v) : v;
  if (s === undefined || s === '') throw refuse(`missing field: ${k}`);
  if (typeof s !== 'string') throw refuse(`bad value: ${k} must be text`);
  return s;
};
const nullableText = (k, v) => (v === null ? null : text(k, v));
const int = (min) => (k, v) => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < min) throw refuse(`bad number: ${k} must be an integer >= ${min}`);
  return n;
};
const matching = (re, what) => (k, v) => {
  if (typeof v !== 'string' || !re.test(v)) throw refuse(`bad ${what}: ${k} does not match ${re}`);
  return v;
};
const yesNo = (k, v) => {
  if (v !== 'yes' && v !== 'no') throw refuse(`bad value: ${k} must be yes or no`);
  return v;
};
const task = matching(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'task');
const agent = matching(/^[A-Za-z0-9_-]+$/, 'agent');
const count = int(0);
const round = int(1);

// kind -> [required fields, optional fields], each field -> normalizer
const SCHEMA = {
  session: [{ id: text }, { note: text }],
  tag: [{ agent, task, round }, {}],
  audit: [{ task, round, auditor: text, reported: count, unique: count, confirmed: count, refuted: count, unproven: count }, { found_confirmed: count }],
  codex: [{ task, round, log: text }, {}],
  tdd: [{ task, red: yesNo, green: yesNo, tests_added: count }, {}],
  correction: [{ task, round: int(2) }, {}],
  escaped: [{ task, note: text }, {}],
};
// Fields the code derives and stores; accepted on read, refused on input.
const DERIVED = { codex: [{ tokens: count }, { model: nullableText, account: nullableText }] };

function validate(fields, [required, optional], derived) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw refuse('fields must be an object');
  const [dReq, dOpt] = derived ?? [{}, {}];
  const all = { ...required, ...optional, ...dReq, ...dOpt };
  for (const k of Object.keys(fields)) if (!Object.hasOwn(all, k)) throw refuse(`unknown field: ${k}`);
  const out = {};
  for (const [k, fn] of Object.entries({ ...required, ...dReq })) out[k] = fn(k, fields[k]);
  for (const [k, fn] of Object.entries({ ...optional, ...dOpt })) if (fields[k] !== undefined) out[k] = fn(k, fields[k]);
  return out;
}

// Tokens: the wrapper's `codex-audit: tokens=<n>` line (taken from codex's own stderr) wins. Older logs fall back to the
// last `tokens used` pair; there the number is the leading digits of the next line, because codex's stdout can follow
// it without a newline. The count is not checked here: record() refuses unsafe integers.
export function parseCodexLog(logText) {
  const out = { tokens: null, model: null, account: null };
  const ls = String(logText).split(/\r?\n/).map((l) => l.trim());
  let wrapper = null;
  ls.forEach((l, i) => {
    let m;
    if ((m = /^codex-audit:\s*tokens=(\d+)$/i.exec(l))) wrapper = Number(m[1]);
    else if (l === 'tokens used' && (m = /^\d[\d,]*/.exec(ls[i + 1] ?? ''))) out.tokens = Number(m[0].replaceAll(',', ''));
    else if (out.model === null && (m = /^model:\s*(\S.*)$/.exec(l))) out.model = m[1];
    else if ((m = /^codex-audit:\s*account=(\S+)/i.exec(l))) out.account = m[1];
  });
  if (wrapper !== null) out.tokens = wrapper;
  return out;
}

const ledgerPath = (itemDir) => path.join(itemDir, 'metrics', 'ledger.jsonl');

export function record(itemDir, kind, fields) {
  if (!Object.hasOwn(SCHEMA, kind)) throw refuse(`unknown kind: ${kind}`);
  const norm = validate(fields, SCHEMA[kind]);
  if (kind === 'codex') {
    let log;
    try { log = fs.readFileSync(norm.log, 'utf8'); } catch { throw refuse(`codex log unreadable: ${norm.log}`); }
    const parsed = parseCodexLog(log);
    if (parsed.tokens === null) throw refuse(`codex log has no "tokens used" count: ${norm.log}`);
    Object.assign(norm, parsed, { tokens: count('tokens', parsed.tokens) });
  }
  const row = { kind, time: new Date().toISOString(), ...norm };
  fs.mkdirSync(path.dirname(ledgerPath(itemDir)), { recursive: true });
  fs.appendFileSync(ledgerPath(itemDir), JSON.stringify(row) + '\n');
  return row;
}

export function readLedger(itemDir) {
  const out = { rows: [], errors: [] };
  let raw;
  try { raw = fs.readFileSync(ledgerPath(itemDir), 'utf8'); } catch { return out; }
  raw.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((l, i) => {
    if (!l.trim()) return;
    try {
      const { kind, time, ...rest } = JSON.parse(l);
      if (!Object.hasOwn(SCHEMA, kind)) throw new Error(`unknown kind: ${kind}`);
      if (typeof time !== 'string' || Number.isNaN(Date.parse(time))) throw new Error('bad time');
      out.rows.push({ kind, time, ...validate(rest, SCHEMA[kind], DERIVED[kind]) });
    } catch (e) {
      out.errors.push({ line: i + 1, message: e.message });
    }
  });
  return out;
}

export function main(argv) {
  if (argv.length < 2) {
    console.error('usage: ledger.mjs <itemDir> <kind> key=value ...');
    return 2;
  }
  const [itemDir, kind, ...pairs] = argv;
  try {
    const entries = pairs.map((p) => {
      const i = p.indexOf('=');
      if (i < 1) throw refuse(`bad argument: ${p} (expected key=value)`);
      return [p.slice(0, i), p.slice(i + 1)];
    });
    if (new Set(entries.map(([k]) => k)).size !== entries.length) throw refuse('duplicate field');
    record(itemDir, kind, Object.fromEntries(entries));
    console.log(`recorded ${kind}`);
    return 0;
  } catch (e) {
    console.error(`ledger: ${String(e.message).replace(/\s+/g, ' ')}`);
    return e.code === 'REFUSED' ? 2 : 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = main(process.argv.slice(2));
