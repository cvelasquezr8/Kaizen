// Plan gate: the checks a plan judge keeps deducting for, run on the text before the judge sees it.
// Specs carry their proof, validators can fail with an exact Expected, evidence is tagged and locatable, risks are answered
// with a rollback, tasks have one outcome and a dependency, and the shell is declared. Text in, findings out; opt-in via --gate.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { plain } from '../../hooks/lib/board-rows.mjs';
import { scan, section, tablesIn, planOf } from './plan-lint.mjs';
import { parseWorkerSetting, isInlineRow } from '../metrics/worker-setting.mjs';

const SPEC = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(S\d+)\b/;
const ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s/;
const TAG = /\b(?:VERIFIED|OWNER-SAID|ASSUMED|GAP)\b/;
const DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const SAVED = /[\w.~/\\-]+\.(?:txt|log|json|jsonl|md|csv|out)\b/;
const LOCATOR = /((?:[A-Za-z]:)?[\w.~/\\-]*\.\w+):(\d+)(?:[-–](\d+))?/g;
const SPAN = /^(.+?):(\d+)(?:[-–](\d+))?$/;
const MASKED = /;\s*echo\b|&&\s*echo\b|\|\|\s*(?:echo\b|true\b|exit\s+0\b)/i;
const FILTERED = /(?<!\|)\|(?!\|)\s*(?:tail|head|grep|findstr|Select-String)\b/i;
// pipefail exempts a filter pipe only when the command starts by setting it: set -o pipefail, set -euo pipefail.
const PIPEFAIL = /^\s*set\s+-[a-z]*o\s+pipefail\s*(?:;|&&)/;
const KEYWORD = /^(?:git\s+grep|grep|findstr|Select-String|ls|cat|test|echo|type|dir)(?=\s|$)|^\[/i;
const VAGUE = /(?<![\w-])(?:or more|at least|about|some|several|non-empty|exists|etc|e\.g\.)(?![\w-])/i;

const blank = (c) => /^(-|—|tbd)?$/i.test(plain(c ?? ''));
const lineCount = (text) => {
  const n = text.split(/\r?\n/).length;
  return text.endsWith('\n') ? n - 1 : n;
};

const backticked = (cell) => [...cell.matchAll(/(`+)(.+?)\1/g)].map((m) => m[2].trim());

// Commands of a Validator cell: its backticked spans, else the raw cell; a table-escaped pipe is restored.
function commands(cell) {
  const spans = backticked(cell);
  return (spans.length ? spans : [cell.trim()]).map((c) => c.replace(/\\\|/g, '|')).filter(Boolean);
}

// Quoted strings are data, not shell syntax: each becomes a placeholder word before the command is matched.
const unquoted = (c) => c.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '_q_');
// pipefail only makes a pipe into a filter keep the failing exit; a trailing echo or || true still hides it.
const masked = (c) => {
  const u = unquoted(c);
  return MASKED.test(u) || (FILTERED.test(u) && !PIPEFAIL.test(c));
};
const keywordOnly = (c) => {
  const segs = unquoted(c).split(/&&|\|\||;|\|/).map((x) => x.trim()).filter(Boolean);
  return segs.length > 0 && segs.every((x) => KEYWORD.test(x));
};
const inexact = (e) => !/\d|"[^"]+"|`[^`]+`|\b[A-Z]{2,}\b/.test(e) || VAGUE.test(e);

// ---- criteria -----------------------------------------------------------------------------------------------------

const CRITERION = /^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*|__)?(AC\d+)(?![A-Za-z0-9])(?:\*\*|__)?/;

// The criterion lines in [from, to): each list item that starts with an id, with its continuation lines up to the next
// list item, blank line or heading; `text` is what follows the id. s: the scan with comments removed; raw: the lines as written.
function criteriaIn(s, raw, from, to) {
  const out = [];
  let cur = null;
  for (let i = from; i < to; i++) {
    const l = s.lines[i];
    // A fenced line, or one that holds only a comment, is not read and does not end the criterion.
    if (s.fenced[i] || (!l.trim() && raw[i].trim())) continue;
    const m = CRITERION.exec(l);
    if (m) {
      cur = { id: m[1], line: i + 1, at: [i], text: l.slice(m[0].length) };
      out.push(cur);
    } else if (!l.trim() || /^\s*(?:[-*+]|\d+[.)])\s|^ {0,3}#{1,6}\s/.test(l)) cur = null;
    else if (cur) {
      cur.at.push(i);
      cur.text += ` ${l.trim()}`;
    }
  }
  return out;
}

// ---- specs --------------------------------------------------------------------------------------------------------

// Reports the specs that lack their proof and returns the criterion lines found under them.
function specs(s, clean, add) {
  const sec = section(s, /^##\s+Specs\b/i);
  const criteria = [];
  if (!sec) return criteria;
  const starts = [];
  for (let i = sec.from; i < sec.to; i++) if (!s.fenced[i] && SPEC.test(s.lines[i])) starts.push(i);
  for (const a of starts) {
    let b = a + 1;
    while (b < sec.to && (s.fenced[b] || !(SPEC.test(s.lines[b]) || /^#{1,6}\s/.test(s.lines[b])))) b++;
    const own = criteriaIn(clean, s.lines, a, b);
    criteria.push(...own);
    // A criterion names its own tasks: its Validator: is not the spec's.
    const skip = new Set(own.flatMap((c) => c.at));
    const read = (keep) => s.lines.slice(a, b).filter((_, j) => !s.fenced[a + j] && keep(a + j)).join('\n');
    const body = read(() => true);
    const outside = read((i) => !skip.has(i));
    const id = s.lines[a].match(SPEC)[1];
    for (const [rule, key, text] of [['spec-no-validator', 'Validator:', outside], ['spec-no-boundary', 'Boundary:', body], ['spec-no-negative', 'Negative:', body]]) {
      if (!text.includes(key)) add(a + 1, rule, `${id} has no ${key}`);
    }
  }
  return criteria;
}

// ---- validators ---------------------------------------------------------------------------------------------------

// Rows the validator rules read: live task rows and the rows of the first table under the final review heading.
function gateRows(s, live) {
  const rows = live.map((r) => ({ line: r.line, name: plain(r.id) || `row ${r.line}`, validator: r.validator, expected: r.expected }));
  const sec = section(s, /^##\s+(?:Final review|Audit table)\b/i);
  const t = sec && tablesIn(s, sec.from, sec.to)[0];
  if (t) {
    const col = (...n) => t.names.findIndex((x) => n.includes(x));
    const [id, state, validator, expected] = [col('task', 'id'), col('state', 'status'), col('validator'), col('expected')];
    for (const r of t.rows) {
      if (/^dropped/i.test(plain(r.cells[state] ?? ''))) continue;
      rows.push({ line: r.line, name: plain(r.cells[id] ?? '') || `row ${r.line}`, validator: r.cells[validator] ?? '', expected: expected >= 0 ? r.cells[expected] ?? '' : '', final: true });
    }
  }
  return rows;
}

function validators(s, live, add) {
  for (const r of gateRows(s, live)) {
    const raw = s.lines[r.line - 1];
    if (r.final && blank(r.validator)) add(r.line, 'no-validator', `${r.name} has no validator`);
    if (r.final && blank(r.expected) && !/Expected:/i.test(raw)) add(r.line, 'no-expected', `${r.name} has no Expected`);
    const cmds = commands(r.validator);
    if (cmds.some(masked)) add(r.line, 'masked-exit', `${r.name}: the validator can hide a failing exit (trailing echo, || true or a pipe into a filter)`);
    if (cmds.some(keywordOnly)) add(r.line, 'keyword-check', `${r.name}: the validator only greps or lists text; it runs nothing`);
    const exp = blank(r.expected) ? (raw.match(/Expected:((?:\\\||[^|])*)/i)?.[1] ?? '') : r.expected;
    if (exp.trim() && inexact(exp)) add(r.line, 'inexact-expected', `${r.name}: Expected is not exact (no count, string or capital word, or a vague phrase)`);
  }
}

// ---- estimates ----------------------------------------------------------------------------------------------------

const EST = /\best ([1-9]\d*) min\b/;

// Live task rows and final-review rows with the minutes of their `est <n> min` token (null when it is missing or n is 0).
function estimates(s, live) {
  return gateRows(s, live).map((r) => ({ line: r.line, name: r.name, minutes: Number(EST.exec(s.lines[r.line - 1])?.[1]) || null }));
}

export function estimateRows(text) {
  const s = scan(text);
  return estimates(s, planOf(s).rows.filter((r) => !r.dropped));
}

// ---- evidence -----------------------------------------------------------------------------------------------------

// Items of the Evidence section: list items with their continuation lines, and table body rows; the lead is the text before them.
function evidenceItems(s, sec) {
  const tableRows = new Set(tablesIn(s, sec.from, sec.to).flatMap((t) => t.rows.map((r) => r.line - 1)));
  const items = [];
  const lead = [];
  let cur = null;
  for (let i = sec.from; i < sec.to; i++) {
    if (s.fenced[i]) continue;
    const l = s.lines[i];
    if (tableRows.has(i)) {
      items.push({ line: i + 1, lines: [{ n: i + 1, text: l }] });
      cur = null;
    } else if (ITEM.test(l)) {
      cur = { line: i + 1, lines: [{ n: i + 1, text: l }] };
      items.push(cur);
    } else if (!l.trim() || /^#{1,6}\s/.test(l)) cur = null;
    else if (cur) cur.lines.push({ n: i + 1, text: l });
    else if (!items.length) lead.push(l);
  }
  return { items, lead: lead.join('\n') };
}

// { path, n, m } for each path:N or path:N-M in a line. A backticked span that is exactly path:N or path:N-M is one locator, spaces
// in the path included; URLs and tokens with < or * are skipped.
function locators(text) {
  const out = [];
  const line = text.replace(/(`+)(.+?)\1/g, (all, _t, inner) => {
    const m = inner.trim().match(SPAN);
    if (!m || /[<*]|:\/\//.test(m[1])) return all;
    out.push({ path: m[1].trim(), n: Number(m[2]), m: m[3] === undefined ? null : Number(m[3]) });
    return ' '.repeat(all.length);
  });
  const masked = line.replace(/[A-Za-z][\w+.-]*:\/\/\S*/g, (u) => ' '.repeat(u.length));
  for (const m of masked.matchAll(LOCATOR)) {
    const a = masked.lastIndexOf(' ', m.index) + 1;
    const b = masked.indexOf(' ', m.index);
    if (/[<*]/.test(masked.slice(a, b < 0 ? undefined : b))) continue;
    out.push({ path: m[1], n: Number(m[2]), m: m[3] === undefined ? null : Number(m[3]) });
  }
  return out;
}

// Resolver for a cited path: absolute as is, ~/ from the home folder, else the plan's folder, its parent, its grandparent, then each repo.
// Returns the first existing regular file or null.
function finder(file, repos) {
  const here = path.dirname(path.resolve(file || 'plan.md'));
  const bases = [here, path.dirname(here), path.dirname(path.dirname(here)), ...repos.map((r) => path.resolve(r))];
  return (p) => {
    const cands = p.startsWith('~/') || p.startsWith('~\\') ? [path.join(os.homedir(), p.slice(2))] : path.isAbsolute(p) ? [p] : bases.map((b) => path.resolve(b, p));
    for (const c of cands) {
      try {
        if (fs.statSync(c).isFile()) return c;
      } catch { /* try the next folder */ }
    }
    return null;
  };
}

function evidence(s, add, file, repos) {
  const sec = section(s, /^##\s+Evidence\b/i);
  if (!sec) return add(1, 'no-evidence', 'no ## Evidence section');
  const { items, lead } = evidenceItems(s, sec);
  const find = finder(file, repos);
  const cache = new Map();
  const lookup = (p) => {
    if (cache.has(p)) return cache.get(p);
    let found = null;
    try {
      const f = find(p);
      if (f) found = lineCount(fs.readFileSync(f, 'utf8'));
    } catch { /* unreadable: reported as not found */ }
    cache.set(p, found);
    return found;
  };
  for (const it of items) {
    const text = it.lines.map((x) => x.text).join('\n');
    const own = TAG.test(text);
    if (!own && !TAG.test(lead)) add(it.line, 'untagged-claim', 'claim has no tag (VERIFIED, OWNER-SAID, ASSUMED or GAP)');
    if (/\bVERIFIED\b/.test(own ? text : lead)) {
      if (!it.lines.some((x) => locators(x.text).length) && !SAVED.test(text)) add(it.line, 'unsaved-evidence', 'VERIFIED claim cites no path:line and no saved output file');
      if (!DATE.test(text) && !DATE.test(lead)) add(it.line, 'no-date', 'VERIFIED claim has no date (YYYY-MM-DD)');
    }
  }
  for (let i = sec.from; i < sec.to; i++) {
    if (s.fenced[i]) continue;
    for (const { path: p, n, m } of locators(s.lines[i])) {
      const count = lookup(p);
      const range = `${p}:${n}${m === null ? '' : `-${m}`}`;
      // A token with no path separator that is found nowhere (host:port, a bare word) is not a citation.
      if (count === null) { if (/[/\\]/.test(p)) add(i + 1, 'bad-locator', `\`${p}\` not found`); }
      else if (n < 1 || (m !== null && m < n)) add(i + 1, 'bad-locator', `${range} is not a valid line range`);
      else if (n > count || (m ?? 0) > count) add(i + 1, 'bad-locator', `\`${p}:${n > count ? n : m}\` beyond its ${count} lines`);
    }
  }
}

// ---- risks --------------------------------------------------------------------------------------------------------

function risks(s, live, add) {
  const sec = section(s, /^##\s+Risks\b/i);
  const head = sec ? sec.from : 1;
  const items = [];
  const body = [];
  if (sec) {
    for (let i = sec.from; i < sec.to; i++) {
      if (s.fenced[i]) continue;
      const l = s.lines[i];
      body.push(l);
      if (ITEM.test(l)) items.push({ line: i + 1, text: l });
      else if (items.length) items.at(-1).text += `\n${l}`;
    }
  }
  const text = body.join('\n');
  for (const it of items) if (!/\b(?:Answer|Validators?|Residual):/i.test(it.text)) add(it.line, 'risk-unanswered', 'risk has no Answer:, Validator: or Residual:');
  if (!/misclassif|false positive|false negative/i.test(text)) add(head, 'premortem-gap', 'no misclassification risk');
  if (!/enforce|bypass/i.test(text)) add(head, 'premortem-gap', 'no incomplete-enforcement risk');
  const high = live.filter((r) => r.risk === 'high');
  if (high.length && !/Installed state:/i.test(text)) add(head, 'rollback-gap', 'no Installed state: in Risks');
  for (const r of high) {
    const id = plain(r.id).split(/\s+/)[0];
    const named = id && new RegExp(`(?<!\\w)${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`);
    if (!items.some((it) => named && named.test(it.text) && it.text.includes('Rollback:'))) add(r.line, 'rollback-gap', `${id || 'task'} is high risk and no Risks item names it with Rollback:`);
  }
}

// ---- task shape ---------------------------------------------------------------------------------------------------

function shape(s, live, add) {
  for (const r of live) {
    if (/\s(?:and|plus|\+|&)\s/i.test(plain(r.id))) add(r.line, 'two-outcomes', `${plain(r.id)} names two outcomes`);
    if (!/depends on/i.test(s.lines[r.line - 1])) add(r.line, 'no-depends', `${plain(r.id) || `row ${r.line}`} has no depends on`);
  }
  if (!s.lines.slice(0, s.log).some((l, i) => !s.fenced[i] && /^\s*Shell:\s*\S/.test(l))) add(1, 'no-shell', 'no Shell: line naming the shell the validators run in');
}

// ---- production code and failure logs -----------------------------------------------------------------------------

const PRODUCTION = /^ {0,3}Production code:\s*(yes|no)\s*$/i;
const FAILURE_HEADING = /^##\s+Failure and logs\b/i;
const FAILURE_COLUMNS = ['Failure point', 'Event', 'Level', 'Ids', 'Cause', 'Decision', 'Upstream status'];
const ID_WORDS = new Set(['id', 'ids', 'identifier', 'identifiers', 'hash', 'hashes']);
const LEVELS = ['debug', 'info', 'warn', 'warning', 'error', 'fatal', 'critical'];
const PLACEHOLDERS = new Set(['tbd', 'todo', 'n/a', 'none']);
// Words that mean a secret or personal data; the extra entries are field names that join two words. Read case-insensitively, each word
// with an optional plural or possessive, with or without spaces between the words (`first name`, `firstname`, `apikey`, `drivers license`).
const SENSITIVE_WORDS = ['password', 'token', 'secret', 'api key', 'private key', 'ssn', 'card number', 'cvv', 'email', 'phone', 'name', 'first name', 'last name', 'full name', 'date of birth', 'dob', 'birthdate', 'address', 'driver license', 'ip address', 'request body', 'payload', 'full body', 'e mail', 'user name', 'access token', 'refresh token', 'auth token', 'phone number', 'birth date'];
const termWord = (w) => (w === 'of' || w === 'e' ? w : w === 'body' ? 'bod(?:y|ies)' : `${w}(?:e?s)?`);
const SENSITIVE_TERM = [...SENSITIVE_WORDS].sort((a, b) => b.length - a.length).map((t) => t.split(' ').map(termWord).join('\\s*')).join('|');
const SENSITIVE = new RegExp(`(?<![a-z])(${SENSITIVE_TERM})(?![a-z])(?:\\s+(ids?|count|type|length|hash(?:es)?)(?![a-z]))?`, 'g');
// A hash of these is not the value; a hash of a secret or of low-entropy personal data (ssn, phone, dob, name, address) is guessable.
const HASH_SAFE = /^(?:payloads?|(?:requests?|full)\s*bod(?:y|ies)|e\s*mails?)$/;
const EMAIL_ADDRESS = /[^\s@,;()<>]+@[^\s@,;()<>]+/;
const PHONE_NUMBER = /(?<![\w-])(?:\+\d[\d ().-]{6,}\d|(?:1[ .-])?(?:\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}|\d{3}[ .-]\d{3}[ .-]\d{4})(?: ?(?:x|ext\.?) ?\d{1,6})?|\d{10,15})(?![\w-])/i;

// Words of a field description: camelCase, acronym boundaries (`APIKey`), snake_case and punctuation split, lowercase.
const words = (v) => v.replace(/['\u2019]s(?![A-Za-z])/gi, 's').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z]{2,})/g, '$1 $2').split(/[^A-Za-z]+/).filter(Boolean).map((w) => w.toLowerCase());

// What a cell says it logs that it must not: a listed word (unless an id, count, type, length or a safe hash of it follows in the same
// comma, semicolon or slash separated field), a raw email address or a phone number.
function sensitive(value) {
  for (const field of value.split(/[,;/|]/)) {
    // A file or host name is not a person's name.
    for (const m of words(field).join(' ').replace(/(?<![a-z])(file|host) name/g, '$1name').matchAll(SENSITIVE)) {
      if (!m[2] || (m[2].startsWith('hash') && !HASH_SAFE.test(m[1]))) return `"${m[1]}"`;
    }
  }
  if (EMAIL_ADDRESS.test(value)) return 'a raw email address';
  return PHONE_NUMBER.test(value) ? 'a raw phone number' : '';
}

// Each line without its `<!-- ... -->` comments (a comment can span lines). A marker inside a fence or a code span opens nothing.
function uncommented(lines, fenced) {
  let open = false;
  return lines.map((line, i) => {
    if (fenced[i]) return line;
    const code = line.replace(/(`+).+?\1/g, (m) => ' '.repeat(m.length));
    let out = '';
    let from = 0;
    while (from < line.length) {
      const at = (open ? line : code).indexOf(open ? '-->' : '<!--', from);
      if (at < 0) {
        if (!open) out += line.slice(from);
        break;
      }
      if (!open) out += line.slice(from, at);
      open = !open;
      from = at + (open ? 4 : 3);
    }
    return out;
  });
}

// Where the plan's header ends: the first ## heading outside a fence, or the end of the text.
const headerEnd = (s) => {
  const end = s.lines.findIndex((l, i) => !s.fenced[i] && /^##\s/.test(l));
  return end < 0 ? s.lines.length : end;
};

// Each header line that `re` matches, outside fences, with what `re` captures. s: the scan with comments removed.
function headerValues(s, re) {
  const out = [];
  for (let i = 0; i < headerEnd(s); i++) {
    const m = !s.fenced[i] && re.exec(s.lines[i]);
    if (m) out.push({ line: i + 1, value: m[1] });
  }
  return out;
}

// The plan's Production code: yes or no, read before the first ## heading, outside fences, comments and indented code (s: the scan with comments removed); null (with a finding) when it is missing or contradicts itself.
function production(s, add) {
  const { lines } = s;
  const values = new Map();
  for (let i = 0; i < headerEnd(s); i++) {
    const m = !s.fenced[i] && PRODUCTION.exec(lines[i]);
    if (m && !values.has(m[1].toLowerCase())) values.set(m[1].toLowerCase(), i + 1);
  }
  if (values.size === 1) return { yes: values.has('yes'), line: [...values.values()][0] };
  add(1, 'no-production-line', values.size ? 'conflicting Production code: lines' : 'no Production code: yes or Production code: no line before the first ## heading');
  return null;
}

// A cell with no letter or digit, or only a placeholder word once emphasis marks and a closing . or : are dropped, says nothing.
const cellText = (c) => c.replace(/[_~*<>]/g, '').trim().replace(/[.:]+$/, '').trim().toLowerCase();
const saysNothing = (t) => !/[\p{L}\p{N}]/u.test(t) || PLACEHOLDERS.has(t);

// Every table of the section that has all the columns, or one finding when none does.
function failureTables(s, add, from, to) {
  const tables = tablesIn(s, from, to);
  if (!tables.length) return add(from, 'no-failure-logs', 'the ## Failure and logs section has no table');
  const lower = FAILURE_COLUMNS.map((c) => c.toLowerCase());
  const full = tables.filter((x) => lower.every((c) => x.names.includes(c)));
  if (!full.length) {
    const missing = FAILURE_COLUMNS.filter((c) => !tables[0].names.includes(c.toLowerCase()));
    return add(tables[0].at + 1, 'no-failure-logs', `the Failure and logs table has no ${missing.join(', ')} column`);
  }
  for (const t of full) {
    if (!t.rows.length) add(t.at + 1, 'no-failure-logs', 'the Failure and logs table has no row');
    for (const r of t.rows) {
      const cell = Object.fromEntries(FAILURE_COLUMNS.map((c) => [c, plain(r.cells[t.names.indexOf(c.toLowerCase())] ?? '')]));
      const empty = Object.fromEntries(FAILURE_COLUMNS.map((c) => {
        const text = cellText(cell[c]);
        return [c, saysNothing(text) && !(c === 'Upstream status' && (text === 'none' || text === 'n/a'))];
      }));
      for (const c of FAILURE_COLUMNS) if (empty[c]) add(r.line, 'no-failure-logs', `${c} is empty or a placeholder`);
      const level = cell.Level.toLowerCase();
      if (!empty.Level && !LEVELS.includes(level)) add(r.line, 'no-failure-logs', `Level "${cell.Level}" is not one of ${LEVELS.join(', ')}`);
      if (!empty.Ids && words(cell.Ids).filter((w) => ID_WORDS.has(w)).length < 2) add(r.line, 'no-failure-logs', 'Ids needs at least two id or hash fields (who and what, plus the input by reference)');
      for (const c of ['Ids', 'Event']) {
        const value = cell[c].normalize('NFKC');
        const what = sensitive(value);
        if (what) add(r.line, 'failure-logs-sensitive', `${c} names ${what}: log ids and hashes, never secrets or personal data`);
        else if ([...value].some((ch) => ch.charCodeAt(0) > 127 && /\p{L}/u.test(ch))) add(r.line, 'failure-logs-sensitive', `${c} has non-ASCII letters in a logged field: write field names in ASCII`);
      }
    }
  }
}

// A production plan names, per failure point, what is logged and why. Every `## Failure and logs` section is read (a ### sub-heading stays inside it).
function failureLogs(s, add, line) {
  const heads = s.lines.map((l, i) => i).filter((i) => !s.fenced[i] && FAILURE_HEADING.test(s.lines[i]));
  if (!heads.length) return add(line, 'no-failure-logs', 'Production code: yes needs a ## Failure and logs section');
  for (const h of heads) {
    const next = s.lines.findIndex((l, i) => i > h && !s.fenced[i] && /^##\s/.test(l));
    failureTables(s, add, h + 1, next < 0 ? s.lines.length : next);
  }
}

// ---- worker setting -----------------------------------------------------------------------------------------------

const DECLARES_SETTINGS = /^ {0,3}Worker setting:\s*declared\s*$/i;
const TASKS_HEADING = /^##\s+(?:Tasks|Task table)\b/i;
// Files an agent reads as instructions: a change to one is never low-effort work, whatever its extension.
const INSTRUCTION_PATH = /(?:^|\/)(?:(?:CLAUDE|AGENTS|CORE)\.md|[^/]*SKILL\.md)$|(?:^|\/)(?:\.kaizen|method|skills|agents)\//i;
// The same docs-and-config rule the review risk tier applies to changed paths (tools/risk-tier).
const DOCS_OR_CONFIG = /\.(?:md|txt|json|jsonc|yml|yaml|toml|ini|csv)$/i;
const CODE_CONFIG = /(?:^|\/)(?:package\.json|package-lock\.json|[^/]*\.lock|tsconfig[^/]*\.json)$/i;
const docsOrConfig = (p) => DOCS_OR_CONFIG.test(p) && !CODE_CONFIG.test(p);

// The words of a cell as paths: forward slashes, without quotes, brackets, trailing punctuation or a line suffix; URLs are not paths.
const pathWords = (cell) => cell.split(/[\s,;|]+/)
  .map((w) => w.replace(/\\/g, '/').replace(/#.*$/, '').replace(/^[`'"(*]+|[`'")*.:]+$/g, '').replace(/:\d+(?:[-–]\d+)?$/, ''))
  .filter((w) => w && !w.includes('://') && !/^(?:e\.g|i\.e)$/i.test(w));

// A Markdown link reads as its target.
const unlinked = (cell) => cell.replace(/\[[^\]]*\]\(([^)]*)\)/g, ' $1 ');

// Every path a row names as its edit surface. Prose also holds slashes, so a Detail word is a path when it ends in a file extension,
// or inside an `edit surface` clause holds a slash or is a whole entry on its own; a Files entry is always one.
function surfaceOf(detailCell, filesCell) {
  const [detail, files] = [detailCell, filesCell].map(unlinked);
  const listed = files.replace(/\([^)]*\)/g, ' ').split(/[,;]/)
    .filter((e) => !/^\s*(?:none|item folder only|-|—)?\s*$/i.test(e))
    .flatMap(pathWords);
  const clauses = [...detail.matchAll(/\bedit surface\b([^;]*)/gi)].flatMap(([, clause]) => [
    ...pathWords(clause).filter((w) => w.includes('/')),
    // A bare name such as Dockerfile is a path when it is all its entry holds.
    ...clause.replace(/\([^)]*\)/g, ' ').split(',').filter((e) => /^\s*\S+\s*$/.test(e)).flatMap(pathWords).filter((w) => !/^(?:none|-|—)$/i.test(w)),
  ]);
  const named = pathWords(detail).filter((w) => /\.[A-Za-z]\w*$/.test(w));
  const instructions = [...pathWords(detail), ...pathWords(files)].filter((w) => INSTRUCTION_PATH.test(w));
  return { instructions, code: [...listed, ...clauses, ...named].filter((w) => !docsOrConfig(w)) };
}

// A plan whose header says `Worker setting: declared` names, on every live task row, the model and effort of its worker, and gives
// low effort only to normal-risk docs and config work. Older plans have no such line and are not read. s: the scan with comments removed,
// so that a commented-out table is not read in place of the visible one.
function workerSettings(s, add) {
  // The header ends at the first ## heading, also one with the leading spaces the declaration line may have.
  const end = s.lines.findIndex((l, i) => !s.fenced[i] && /^ {0,3}##\s/.test(l));
  if (!s.lines.slice(0, end < 0 ? s.lines.length : end).some((l, i) => !s.fenced[i] && DECLARES_SETTINGS.test(l))) return;
  const sec = section(s, TASKS_HEADING);
  const table = sec && tablesIn(s, sec.from, sec.to)[0];
  if (!table) return;
  const cellsOf = new Map(table.rows.map((r) => [r.line, r.cells]));
  for (const r of planOf(s).rows.filter((x) => !x.dropped)) {
    const cell = (column) => cellsOf.get(r.line)?.[table.names.indexOf(column)] ?? '';
    const name = plain(r.id) || `row ${r.line}`;
    const detail = cell('detail');
    if (isInlineRow(detail)) continue;
    const declared = parseWorkerSetting(detail);
    if (!declared) add(r.line, 'no-worker-setting', `${name} declares no worker setting (worker <model>/<effort> in Detail)`);
    else if (!declared.ok) add(r.line, 'bad-worker-setting', `${name}: the worker setting cannot be read (one per row; model haiku, sonnet, opus or fable; effort low, medium, high, xhigh or max; each relaunch -> <model>/<effort> (<event>))`);
    else if (declared.settings.some((x) => x.endsWith('/low'))) {
      const { instructions, code } = surfaceOf(detail, cell('files'));
      // The flag of the Risk cell or of Detail: the words in any other cell are not one.
      const why = /^high/i.test(plain(cell('risk'))) || /\brisk\s+high\b/i.test(detail) ? 'the task is risk high'
        : instructions.length ? `${instructions[0]} is an instruction path`
          : code.length ? `${code[0]} is not docs or config` : '';
      if (why) add(r.line, 'low-worker-not-eligible', `${name}: low effort is not allowed: ${why}`);
    }
  }
}

// ---- dependencies -------------------------------------------------------------------------------------------------

const DEPENDS = /^ {0,3}Depends on:(.*)$/i;
const HEX_SHA = /^[0-9a-f]{7,40}$/i;
// The full ref name: a local branch or tag called origin/main must not stand in for the remote-tracking branch.
const ORIGIN_MAIN = 'refs/remotes/origin/main';

// True when the read-only git call succeeds in dir; a folder that is no repo, a missing folder and a missing git all count as no.
const gitOk = (dir, args) => {
  const r = spawnSync('git', args, { cwd: dir, stdio: 'ignore' });
  return !r.error && r.status === 0;
};

// A plan is judged only when the work it depends on is on origin/main, so a plan that rests on a local or feature branch commit is not
// ready: the header says `Depends on: none` or the commit shas it needs. Only local refs are read (no fetch, no network), so the answer
// is as fresh as the last fetch. The ref is always origin/main: a branch name is not a dependency. s: the scan with comments removed.
function dependencies(s, add, repos) {
  const rule = 'depends-not-on-main';
  const found = headerValues(s, DEPENDS).map(({ line, value }) => ({ line, words: value.split(/\s+/).filter(Boolean) }));
  if (!found.length) return add(1, rule, 'no Depends on line');
  for (const { line, words } of found) {
    if (words.length === 1 && words[0].toLowerCase() === 'none') continue;
    if (!words.length || !words.every((w) => HEX_SHA.test(w))) {
      add(line, rule, 'malformed Depends on line');
      continue;
    }
    const withMain = repos.filter((r) => gitOk(r, ['rev-parse', '--verify', '--quiet', `${ORIGIN_MAIN}^{commit}`]));
    if (!withMain.length) {
      add(line, rule, 'origin/main not found');
      continue;
    }
    for (const sha of words) {
      if (withMain.some((r) => gitOk(r, ['merge-base', '--is-ancestor', sha, ORIGIN_MAIN]))) continue;
      add(line, rule, repos.some((r) => gitOk(r, ['cat-file', '-e', `${sha}^{commit}`])) ? `${sha} is not on origin/main` : `${sha} not found`);
    }
  }
}

// ---- user stories -------------------------------------------------------------------------------------------------

const STORY = /^ {0,3}Story:(.*)$/i;
const SOURCE = /^\s*\[(?:ticket|assumed|owner)\]/;
// `Confirmed: <who> <YYYY-MM-DD>`: everything before the date is the name, which may hold periods.
const CONFIRMED = /\bConfirmed:(.*?)\s(\d{4}-\d{2}-\d{2})\b/;
const tagged = ({ text }) => SOURCE.test(text);

// True with a name and a day that exists.
function confirmed({ text }) {
  const m = CONFIRMED.exec(text);
  if (!m || !/\p{L}/u.test(m[1])) return false;
  const day = Date.parse(`${m[2]}T00:00:00Z`);
  return !Number.isNaN(day) && new Date(day).toISOString().startsWith(m[2]);
}

// The tasks after the last `Validator:` of a criterion, up to the end of that sentence.
function namedTasks({ text }) {
  const at = text.lastIndexOf('Validator:');
  if (at < 0) return [];
  return text.slice(at + 'Validator:'.length).split(/\.(?=\s|$)/)[0].split(',').map((t) => plain(t)).filter(Boolean);
}

// The criterion lines of every story the header names, each with its story path and header line. `complete` is false when
// a story is not declared, not readable or empty: an id of the plan may then belong to the part that was not read.
function storyCriteria(header, add, file) {
  const here = path.dirname(path.resolve(file || 'plan.md'));
  const criteria = [];
  let complete = header.length > 0;
  const fail = (line, message) => {
    complete = false;
    add(line, 'story-no-criteria', message);
  };
  for (const { line, value } of header) {
    const names = value.split(',').map((x) => x.trim()).filter(Boolean);
    if (!names.length) fail(line, 'the Story: line names no story');
    for (const story of names) {
      let own = null;
      try {
        const s = scan(fs.readFileSync(path.resolve(here, story), 'utf8'));
        own = criteriaIn({ ...s, lines: uncommented(s.lines, s.fenced) }, s.lines, 0, s.lines.length);
      } catch { /* reported below */ }
      if (!own?.length) fail(line, `\`${story}\` ${own ? 'has no criterion' : 'is not found or unreadable'}`);
      else criteria.push(...own.map((c) => ({ ...c, line, story })));
    }
  }
  return { criteria, complete };
}

// A plan made from a user story carries each of its confirmed criteria, linked to a live task with a validator. Only ids
// and confirmations are compared, never wording. mine: the criterion lines of the specs; s: the scan with comments removed.
function stories(s, mine, add, file) {
  const header = headerValues(s, STORY);
  if (!header.length && !mine.length) return;
  const { criteria: theirs, complete } = storyCriteria(header, add, file);
  if (!header.length) add(mine[0].line, 'story-no-criteria', `${mine[0].id}: criterion lines need a Story: line before the first ## heading`);

  const tasks = new Set(planOf(s).rows.filter((r) => !r.dropped && !blank(r.validator)).map((r) => plain(r.id).split(/\s+/)[0]));
  for (const c of mine) {
    const named = namedTasks(c);
    const dead = named.filter((t) => !tasks.has(t));
    if (!named.length) add(c.line, 'criterion-no-validator', `${c.id} has no Validator: naming a task`);
    else if (dead.length) add(c.line, 'criterion-no-validator', `${c.id} names ${dead.join(', ')}, not a live task with a validator`);
    if (!tagged(c)) add(c.line, 'criterion-unsourced', `${c.id} has no [ticket], [assumed] or [owner] tag after the id`);
    if (!confirmed(c)) add(c.line, 'criterion-unsourced', `${c.id} has no Confirmed: <who> <YYYY-MM-DD>`);
  }

  for (const id of new Set([...mine, ...theirs].map((c) => c.id))) {
    const planned = mine.filter((c) => c.id === id);
    const told = theirs.filter((c) => c.id === id);
    if (planned.length > 1 || told.length > 1) add((planned[1] ?? planned[0] ?? told[0]).line, 'criterion-unsourced', `${id} is used twice`);
    if (!planned.length) add(told[0].line, 'story-no-criteria', `${id} of \`${told[0].story}\` is not in the plan`);
    else if (!told.length) {
      if (complete) add(planned[0].line, 'criterion-unsourced', `${id} is in no story`);
    } else {
      // What the plan line already lacks is reported above; here only what the story line lacks.
      const lacks = (has, what) => {
        const bare = told.find((c) => !has(c));
        if (bare && planned.every(has)) add(planned[0].line, 'criterion-unsourced', `${id} has no ${what} in \`${bare.story}\``);
      };
      lacks(tagged, '[ticket], [assumed] or [owner] tag');
      lacks(confirmed, 'Confirmed: <who> <YYYY-MM-DD>');
    }
  }
}

// Gate findings [{ line, rule, message }] sorted by line. `repos` are the folders searched for evidence locators and for the commits a plan depends on.
export function gateText(text, { file = '', repos = [] } = {}) {
  const s = scan(text);
  const out = [];
  const add = (line, rule, message) => out.push({ line, rule, message });
  const live = planOf(s).rows.filter((r) => !r.dropped);
  const clean = { ...s, lines: uncommented(s.lines, s.fenced) };
  const criteria = specs(s, clean, add);
  validators(s, live, add);
  for (const r of estimates(s, live)) if (r.minutes === null) add(r.line, 'task-no-estimate', `${r.name} has no est <n> min`);
  evidence(s, add, file, repos);
  risks(s, live, add);
  shape(s, live, add);
  const declared = production(clean, add);
  dependencies(clean, add, repos);
  workerSettings(clean, add);
  if (declared?.yes) failureLogs(clean, add, declared.line);
  stories(clean, criteria, add, file);
  return out.sort((a, b) => a.line - b.line);
}

// ---- fail proofs --------------------------------------------------------------------------------------------------

// Why the row's proof is not acceptable, or '' when it is.
function proofProblem(raw, validator, find) {
  const n = backticked(validator).length;
  if (n > 1) return `validator has ${n} commands; a fail proof needs one`;
  const m = raw.match(/Fail proof:\s*(?:`([^`]+)`|([^\s;|]+))/);
  if (!m) return 'no Fail proof: path';
  const p = m[1] ?? m[2];
  let lines;
  try {
    lines = fs.readFileSync(find(p) ?? '', 'utf8').split(/\r?\n/);
  } catch {
    return `fail proof ${p} not found`;
  }
  const first = lines[0].startsWith('proof: command ') ? lines[0].slice('proof: command '.length).trim() : null;
  if (first === null || !commands(validator).some((c) => c.trim() === first)) return 'fail proof was recorded for another command';
  if (!lines.some((l) => /^proof: mutant\s+\S/.test(l))) return 'fail proof names no mutant';
  // 126 and 127 are bash's not-runnable and not-found, above 128 a signal: none of them is a failing validator.
  const exit = lines.filter((l) => l.trim()).at(-1)?.match(/^proof: exit (\d+)\s*$/);
  return exit && Number(exit[1]) >= 1 && Number(exit[1]) <= 125 ? '' : 'fail proof does not show a failing exit';
}

// no-fail-proof findings [{ line, rule, message }]: every live task row and final-review row cites a saved failing run of its validator.
export function proofsText(text, { file = '', repos = [] } = {}) {
  const s = scan(text);
  const find = finder(file, repos);
  const out = [];
  for (const r of gateRows(s, planOf(s).rows.filter((x) => !x.dropped))) {
    const why = proofProblem(s.lines[r.line - 1], r.validator, find);
    if (why) out.push({ line: r.line, rule: 'no-fail-proof', message: `${r.name}: ${why}` });
  }
  return out;
}
