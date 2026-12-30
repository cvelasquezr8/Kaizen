// Proves the Done-means artifacts of the closed tasks of an item. Read-only except with --sync-readme.
// Also exports readBlock, the parser of the fenced name/value blocks (audit gate, closing record), tierOf, closeGate,
// taskGaps and how the reports of a task are named and read, which the close hook reuses.
// Usage: node compliance.mjs <item-dir> [--last N | --task <id> ...] [--memory-project <p> | --no-memory]
//                            [--kaizen-root <dir>] [--sync-readme]
// Prints `PASS <id>` or one `GAP <id> <check>: <detail>` per gap for each task, `GAP item <check>: <detail>` for the item
// checks, then `COMPLIANCE OK|FAIL <item>: <n> tasks[, <g> gaps]`. Exit 0 ok, 1 gaps, 2 usage.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cells, findColumns, plain } from '../../hooks/lib/board-rows.mjs';
import { derivedRows, findingStats, HAND_RECORDED } from '../metrics/findings.mjs';
import { MEASURE_FIELDS, normalize, readLedger, REWORK } from '../metrics/ledger.mjs';
import { loadConfig } from '../metrics/session.mjs';
import { computeTier } from '../risk-tier/risk-tier.mjs';
import { syncReadme, taskId } from './readme-status.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CHECK_SCRIPTS = [['audit-table', 'skills/table-audit/check-audit.mjs'], ['lessons', 'checks/check-lessons.mjs']];
const FALLBACK = 'tools/memory-fallback/memory-fallback.mjs';

const usage = (m) => Object.assign(new Error(m), { usage: true });
const oneLine = (s, n = 200) => String(s).replace(/\s+/g, ' ').trim().slice(0, n);
const rootOf = (opt) => opt ?? process.env.KAIZEN_ROOT ?? path.resolve(here, '..', '..');

// Reports whose id list holds the id: `audits-<ids>-<kind>.md` where the dash-separated parts hold the id's own parts in a row.
// A part that follows and starts with a digit or a lowercase letter belongs to a longer id (T1-5, T1-a for T1), not to a list.
const legacyMatch = (mid, id) => {
  const parts = mid.split('-');
  const want = id.split('-');
  return parts.some((_, i) => want.every((w, k) => parts[i + k] === w) && !/^[0-9a-z]/.test(parts[i + want.length] ?? ''));
};

// The id stands alone in the title or inside a dash-joined list; a longer id (T4a, A5b-5 for A5b) does not match.
const wholeWord = (title, id) => new RegExp(`(?<![A-Za-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9]|-[0-9a-z])`).test(title);

// Memory titles of the project that hold the id, from Engram, or from the memory fallback when Engram is not installed.
// Returns { found } or { error }.
function memoryHas(id, project, root) {
  const raw = Number(process.env.KAIZEN_ENGRAM_TIMEOUT_MS);
  const timeout = Number.isSafeInteger(raw) && raw > 0 ? raw : 10000;
  const bin = process.env.KAIZEN_ENGRAM_BIN || 'engram';
  const script = /\.m?js$/.test(bin);
  const call = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout });
  const scan = (r, title) => {
    if (r.error?.code === 'ETIMEDOUT') return { error: `memory search timed out after ${timeout} ms` };
    if (r.error || r.status !== 0) return { error: `memory search failed: ${oneLine(r.error?.message ?? r.stderr)}` };
    return { found: r.stdout.split(/\r?\n/).some((l) => { const t = title(l); return t !== null && wholeWord(t, id); }) };
  };
  if (!script || fs.existsSync(bin)) {
    const r = script ? call(process.execPath, [bin, 'search', id, '--project', project, '--limit', '10']) : call(bin, ['search', id, '--project', project, '--limit', '10']);
    if (r.error?.code !== 'ENOENT') return scan(r, (l) => /^\[\d+\]\s+#\d+\s+\([^)]*\)\s+—\s+(.*)$/.exec(l)?.[1] ?? null);
  }
  const fallback = path.join(root, FALLBACK);
  if (!fs.existsSync(fallback)) return { error: `memory save not provable (no Engram binary, and ${FALLBACK} not found)` };
  return scan(call(process.execPath, [fallback, 'search', '--project', project, id]), (l) => (l.includes('\t') ? l.slice(l.indexOf('\t') + 1) : null));
}

const FENCE = '```';
// A line without its trailing spaces and CR; a loop, not a regex, so a long run of spaces costs nothing extra.
const trimEndBlank = (l) => { let e = l.length; while (e > 0 && (l[e - 1] === ' ' || l[e - 1] === '\r')) e--; return l.slice(0, e); };

// The last fenced block `name` among the lines: the index of its opener and of its closer (lines.length when it never closes),
// or undefined when there is none. A fence line is exactly three backticks (the opener also the name), trailing spaces or a CR
// aside.
function lastFence(lines, name) {
  const open = FENCE + name;
  let at = -1;
  for (let i = 0; i < lines.length; i++) if (lines[i].startsWith(open) && trimEndBlank(lines[i]) === open) at = i;
  if (at < 0) return undefined;
  let end = at + 1;
  while (end < lines.length && trimEndBlank(lines[end]) !== FENCE) end++;
  return { at, end };
}

// The last fenced block `name` of text: { found: false }, { error } or { fields }. fields maps each allowed field to its rule, a
// RegExp or a function of the value; a field named in optional may be absent. Inside, each non-blank line is `field: value`; the
// first problem in line order is the error (line numbers are the text's), then the first missing field in the order of fields.
// show writes a field name or value of the text into an error.
export function readBlock(text, name, fields, optional = [], show = String) {
  const lines = String(text).split('\n');
  const fence = lastFence(lines, name);
  if (!fence) return { found: false };
  const { at, end } = fence;
  if (end >= lines.length) return { error: 'unclosed fence' };
  const got = {};
  for (let i = at + 1; i < end; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const c = line.indexOf(':');
    const field = line.slice(0, c).trim();
    const value = line.slice(c + 1).trim();
    if (c < 0 || !field || !value) return { error: `bad line ${i + 1}` };
    if (!Object.hasOwn(fields, field)) return { error: `unknown field ${show(field)}` };
    if (Object.hasOwn(got, field)) return { error: `repeated field ${field}` };
    const rule = fields[field];
    if (!(rule instanceof RegExp ? rule.test(value) : rule(value))) return { error: `bad ${field}: ${show(value)}` };
    got[field] = value;
  }
  for (const field of Object.keys(fields)) if (!optional.includes(field) && !Object.hasOwn(got, field)) return { error: `missing field ${field}` };
  return { fields: got };
}

const GATE_FIELDS = {
  status: /^(PASS|FAIL)$/,
  blocking: /^(yes|no)$/,
  blockers: (v) => v === 'none' || v.split(',').every((p) => /^[A-Za-z0-9._-]+$/.test(p.trim())),
  candidate: /^[0-9a-f]{7,64}$/,
  suggested_next: /./,
};
// What the close delivers, named once in the task row: `delivered: <sha or digest>`.
const DELIVERED = /(?<![A-Za-z0-9_])delivered:[ \t]*([0-9a-f]{7,64})(?![A-Za-z0-9])/gi;
export const deliveredIn = (text) => [...text.matchAll(DELIVERED)].map((m) => m[1].toLowerCase());
// One is a prefix of the other: a short sha names the same commit as the full one.
// shortcut: a candidate is compared with the row's delivered token only, never resolved in a repository to prove that the delivered
// commit holds the reviewed diff (the item folder does not name its repository); add that lookup when it does.
export const sameWork = (a, b) => a.startsWith(b) || b.startsWith(a);

// Each range of a repository is computed once in a process, a failure included: a low claim is proven again and again in one.
const computations = new Map();
function computedTier(repo, base, head) {
  const key = JSON.stringify([path.resolve(repo), base, head]);
  if (!computations.has(key)) {
    try {
      computations.set(key, { tier: computeTier({ repo, base, head }).tier });
    } catch (failed) {
      computations.set(key, { failed });
    }
  }
  return computations.get(key);
}

// The review tier of a task, read from audits/<id>-tier.txt (line 1: the risk-tier output, line 2: `repo <path> base <sha>`).
// proposed: the text to judge in place of that file, as before it is written.
// Returns { tier, hasFile, gap }. The tier is low only when the file's low claim is proven against the delivered commit, the
// baseline and flag recorded at approval, and a fresh computation in the repository; any other case is at least medium (high when
// the task was flagged high or the fresh computation came out higher), and a rejected low names why in gap. A task with no tier file is medium or high by its flag.
const TIERS = ['low', 'medium', 'high'];
const higherTier = (a, b) => (TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b);
// `risk high`, `risk: high` and `risk=high`, with any spacing or case.
const BOARD_RAISE = /(?<![A-Za-z0-9_-])risk\s*[:=]?\s*high(?![A-Za-z0-9_-])/i;
const TIER_LINE = /^TIER (low|medium|high) candidate ([0-9a-f]{40}|[0-9a-f]{64})$/;
const TIER_REPO = /^repo (.+) base ([0-9a-f]{40})$/;
export function tierOf(dir, id, row, ledger, proposed) {
  const rows = ledger.filter((x) => x.task === id && x.kind === 'task');
  const mine = rows[0];
  // Any task row of the id that says high counts, not only the first.
  const recordedHigh = rows.some((x) => x.risk === 'high') || BOARD_RAISE.test(row);
  const flag = recordedHigh ? 'high' : 'medium';
  let text = proposed;
  if (text === undefined) {
    try { text = fs.readFileSync(path.join(dir, 'audits', `${id}-tier.txt`), 'utf8'); } catch (e) { return e.code === 'ENOENT' ? { tier: flag, hasFile: false } : { tier: flag, hasFile: true, gap: 'tier file unreadable' }; }
  }
  // Line 1 is the claim; the lines after it are `reason:` lines of the tool output and at most one `repo <path> base <sha>` line.
  const [first, ...rest] = text.split(/\r?\n/);
  const said = TIER_LINE.exec(first ?? '');
  const others = rest.filter((l) => l.trim() !== '' && !l.startsWith('reason:'));
  const repoLines = others.filter((l) => TIER_REPO.test(l));
  if (!said || repoLines.length !== others.length || repoLines.length > 1) return { tier: flag, hasFile: true, gap: 'tier file unreadable' };
  const [, claim, candidate] = said;
  const tier = higherTier(flag, claim);
  // A medium or high claim can only raise the tier, so it needs no repository line.
  if (claim !== 'low') return { tier, hasFile: true };
  if (!repoLines.length) return { tier, hasFile: true, gap: 'tier file unreadable' };
  const [, repo, base] = TIER_REPO.exec(repoLines[0]);
  const reject = (gap, computed = 'low') => ({ tier: higherTier(tier, computed), hasFile: true, gap });
  const delivered = deliveredIn(row);
  const validatorReport = (() => { try { return readBlock(fs.readFileSync(path.join(dir, 'audits', `${id}-validator.md`), 'utf8'), 'kaizen-gate', GATE_FIELDS).fields?.candidate; } catch { return undefined; } })();
  for (const token of [delivered.length === 1 ? delivered[0] : 'none', validatorReport ?? 'none']) if (token === 'none' || !sameWork(candidate, token)) return reject(`tier candidate ${candidate} is not the delivered ${token}`);
  if (!mine?.base || !mine.risk) return reject(`no recorded base for ${id}`);
  if (mine.risk !== 'normal' || recordedHigh) return reject('recorded risk high');
  if (base !== mine.base) return reject(`tier base ${base} is not the recorded base ${mine.base}`);
  if (!fs.existsSync(repo)) return reject('tier repo not found');
  if (candidate.length !== 40) return reject('tier file unreadable');
  const { tier: computed, failed } = computedTier(repo, base, candidate);
  if (failed) return reject(/not a git repository|repository not found/.test(failed.message) ? 'tier repo not found' : 'tier file unreadable');
  if (computed !== 'low') return reject(`recorded tier low, computed ${computed}`, computed);
  return { tier: 'low', hasFile: true };
}

// The last gate block of a report (path relative to the item folder): { fields } or { error }, with missing when there is none.
function readGate(dir, rel) {
  const b = readBlock(fs.readFileSync(path.join(dir, rel), 'utf8'), 'kaizen-gate', GATE_FIELDS, [], reportValue);
  if (b.found === false) return { missing: true, error: `no kaizen-gate block in ${rel}` };
  // A blocking gate lists its blockers, a non-blocking one lists none.
  const bad = b.error ?? ((b.fields.blocking === 'yes') === (b.fields.blockers === 'none') ? `bad blockers: ${reportValue(b.fields.blockers)}` : undefined);
  return bad ? { error: `malformed kaizen-gate block in ${rel}: ${bad}` } : { fields: b.fields };
}

// The legacy reports of an item folder, named `audits-<ids>-<kind>.md` at its root.
export const legacyReports = (dir) => fs.readdirSync(dir).map((f) => /^audits-(.+)-(validator|codex)\.md$/.exec(f)).filter(Boolean);

// The report of one kind for a task (path relative to the item folder), a legacy root file included, or undefined.
function reportOf(dir, id, kind, legacy) {
  const report = `audits/${id}-${kind}.md`;
  if (fs.existsSync(path.join(dir, report))) return report;
  return legacy.find((m) => m[2] === kind && legacyMatch(m[1], id))?.[0];
}

export const there = (file) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));

// True for a link or junction, and for a path whose real place is outside the item folder.
export function isLinked(dir, rel) {
  const file = path.join(dir, rel);
  if (fs.lstatSync(file).isSymbolicLink()) return true;
  const to = path.relative(fs.realpathSync(dir), fs.realpathSync(file));
  return to.startsWith('..') || path.isAbsolute(to);
}

// What read makes of a file the close gate must read: anything but a readable file fails the gate, with the file named.
export function mustRead(dir, rel, read) {
  try {
    if (!fs.statSync(path.join(dir, rel)).isFile()) throw new Error('not a regular file');
    return read();
  } catch (err) {
    throw new Error(`${rel} cannot be read: ${err.code ?? err.message}`);
  }
}

// The gate block of a report.
export const readReport = (dir, rel) => mustRead(dir, rel, () => readGate(dir, rel));

// The audits folder of an item: whether it is a link, and the files in it, none through a link.
export function auditFiles(dir) {
  const audits = path.join(dir, 'audits');
  const linkedFolder = there(audits) && isLinked(dir, 'audits');
  return { linkedFolder, files: there(audits) && !linkedFolder ? fs.readdirSync(audits) : [] };
}

// What follows the id in the name of each report of a task among those files.
export const reportNames = (files, id) => files.filter((f) => f.startsWith(`${id}-`) && f.endsWith('.md')).map((f) => f.slice(id.length + 1, -3));

function auditsOf(dir, id) {
  const { linkedFolder, files } = auditFiles(dir);
  return { linkedFolder, files, names: reportNames(files, id) };
}

// What follows the id in the name of a critic or panel report: a lens may be named anything, and a name that ends in `-r<n>`
// is a later round of it.
export const isLensReport = (name) => name === 'critic' || (/^panel(?:-.+)?$/.test(name) && !/-r\d+$/.test(name));

// The first reports of one kind, validator or codex, under each name they are known by.
export function kindReports(dir, id, kind, linkedFolder, legacy) {
  const report = `audits/${id}-${kind}.md`;
  return [...(!linkedFolder && there(path.join(dir, report)) ? [report] : []), ...legacy.filter((m) => m[2] === kind && legacyMatch(m[1], id)).map((m) => m[0])];
}

// The critic and panel reports among the names of a task.
export const lensReports = (id, names) => names.filter(isLensReport).sort().map((name) => `audits/${id}-${name}.md`);

// `recheck` is the oldest, then `recheck-r<n>` by number.
export const RECHECK = /^recheck(?:-r(\d+))?$/;
// The round of a verdicts file, from what follows the id in its name.
export const verdictRound = (rest) => /^verdicts-r([1-9]\d*)\.md$/.exec(rest)?.[1];

const writtenAt = (dir, rel) => fs.statSync(path.join(dir, rel), { bigint: true }).mtimeNs;

// A block that passes and blocks at once is malformed, whatever its fields say one by one.
export const contradicts = ({ status, blocking }) => status === 'PASS' && blocking === 'yes';

// The close gate of one done row, for the close hook of an item that switched it on: what keeps the close from being recorded.
// Every report of the task is read, under every name it is known by; a link is not followed. The reports the review tier asks
// for must be there with a well-formed block. The first-round gates count, a critic or panel report when it holds one, until a
// recheck exists: then the latest recheck counts, and a FAIL written after it still does. The work they name must be the row's
// `delivered:` token, read from the Detail cell, and the same in all of them. row: all the cells of the board row, joined.
// Throws when a report cannot be read.
export function closeGate(dir, id, { row, detail, ledger }) {
  const gaps = [];
  const required = tierOf(dir, id, row, ledger).tier === 'low' ? ['validator'] : ['validator', 'codex'];
  const { linkedFolder, names } = auditsOf(dir, id);
  const legacy = legacyReports(dir);
  const first = [];
  for (const kind of ['validator', 'codex']) {
    const report = `audits/${id}-${kind}.md`;
    const found = kindReports(dir, id, kind, linkedFolder, legacy);
    const needed = required.includes(kind);
    if (needed && linkedFolder) gaps.push(`missing ${report}: is a link`);
    else if (needed && !found.length) gaps.push(`missing ${report}`);
    first.push(...found.map((rel) => ({ rel, needed })));
  }
  for (const rel of lensReports(id, names)) first.push({ rel, needed: false });
  const latest = names.map((n) => RECHECK.exec(n)).filter(Boolean).sort((a, b) => Number(a[1] ?? 0) - Number(b[1] ?? 0)).at(-1);
  let recheck = latest && `audits/${id}-${latest[0]}.md`;
  if (recheck && isLinked(dir, recheck)) {
    gaps.push(`missing ${recheck}: is a link`);
    recheck = undefined;
  }

  const judged = [];
  for (const { rel, needed } of recheck ? [...first, { rel: recheck, needed: true }] : first) {
    if (isLinked(dir, rel)) {
      gaps.push(`missing ${rel}: is a link`);
      continue;
    }
    const gate = readReport(dir, rel);
    if (gate.missing && !needed) continue;
    const superseded = Boolean(recheck) && rel !== recheck;
    // Equal times are not "after": files written one after the other often carry the same one.
    const late = superseded && writtenAt(dir, rel) > writtenAt(dir, recheck);
    if (gate.error) {
      if (!superseded || needed || late) gaps.push(gate.error);
      continue;
    }
    const { status, blocking, blockers, candidate } = gate.fields;
    const contradiction = contradicts(gate.fields) ? `malformed kaizen-gate block in ${rel}: status PASS with blocking yes` : undefined;
    if (superseded) {
      if (late && status === 'FAIL') gaps.push(`${rel} says FAIL after the latest recheck`);
      else if (contradiction && (needed || late)) gaps.push(contradiction);
      continue;
    }
    if (status === 'FAIL') gaps.push(`${rel} says FAIL (blockers ${reportValue(blockers)}) and no later recheck clears it`);
    else if (contradiction) gaps.push(contradiction);
    judged.push({ rel, candidate });
  }
  const delivered = deliveredIn(detail);
  const wrong = delivered.length === 1 ? judged.filter((j) => !sameWork(j.candidate, delivered[0])) : [];
  if (!delivered.length) gaps.push('the row names no delivered: <sha or digest>');
  else if (delivered.length > 1) gaps.push(`the row names ${delivered.length} delivered: values`);
  else for (const { rel, candidate } of wrong) gaps.push(`${rel} candidate ${candidate} is not the delivered ${delivered[0]}`);
  // Two longer names can both start with a short delivered one and still be different work.
  const clash = wrong.length ? undefined : judged.flatMap((a, i) => judged.slice(i + 1).map((b) => [a, b])).find(([a, b]) => !sameWork(a.candidate, b.candidate));
  if (clash) gaps.push(`${clash[0].rel} and ${clash[1].rel} gates name different candidates: ${clash[0].candidate} and ${clash[1].candidate}`);
  return gaps;
}

// Whether the rows of one task name delivered work that differs between them.
export function deliveredDiffer(details) {
  const named = details.flatMap(deliveredIn);
  return named.some((a) => named.some((b) => !sameWork(a, b)));
}

const VERDICT_FORM = 'expected U<n> <verdict> <auditor>:<id>[,<auditor>:<id>...]';

// The orchestrator under either name, for a finding it raised itself: a source only, never an auditor with a report.
const RAISERS = ['hub', 'orchestrator'];

// The last `kaizen-findings` block of a verdicts file: { found: false }, { line, why }, { textAfter: line } or
// { findings: [{ id, verdict, sources }] }. Each non-blank line is one merged finding, or the block is the single line `none`.
// The whole block is taken or nothing: the rows made from it are append-only, so a half-read list would stay wrong for good.
// For the same reason the block must be the last thing in the file, unlike a gate block: text after it may withdraw it, or the
// block may be an example inside a longer fence.
export function readFindings(text) {
  const lines = String(text).split('\n');
  const fence = lastFence(lines, 'kaizen-findings');
  if (!fence) return { found: false };
  const { at, end } = fence;
  const bad = (i, why) => ({ line: i + 1, why });
  if (end >= lines.length) return bad(at, 'unclosed fence');
  const after = lines.findIndex((l, i) => i > end && l.trim() !== '');
  if (after >= 0) return { textAfter: after + 1 };
  // An auditor is named as the metrics config names its role, or as its critic or panel report is named. Any other name
  // would leave the auditor that was meant with a zero row.
  const roles = loadConfig().auditor_roles ?? {};
  const body = lines.slice(at + 1, end).map((l, i) => ({ line: l.trim(), i: at + 1 + i })).filter((l) => l.line);
  if (!body.length) return bad(at, 'empty block');
  if (body.length === 1 && body[0].line === 'none') return { findings: [] };
  const findings = [];
  const ids = new Set();
  const listed = new Set();
  for (const { line, i } of body) {
    if (line === 'none') return bad(i, '`none` must be the only line');
    const parts = line.split(/\s+/);
    const [id, verdict, sources] = parts;
    if (parts.length !== 3 || !/^U\d+$/.test(id)) return bad(i, VERDICT_FORM);
    // The verdict and source rules are the ledger's own.
    try { normalize('finding', { task: id, round: 1, id, sources, verdict }); } catch (e) { return bad(i, e.message); }
    if (ids.has(id)) return bad(i, `repeated id ${id}`);
    ids.add(id);
    for (const source of sources.split(',')) {
      const auditor = source.slice(0, source.indexOf(':'));
      if (!Object.hasOwn(roles, auditor) && !isLensReport(auditor) && !RAISERS.includes(auditor)) return bad(i, `unknown auditor ${reportValue(auditor)}`);
      if (listed.has(source)) return bad(i, `repeated source ${reportValue(source)}`);
      listed.add(source);
    }
    findings.push({ id, verdict, sources });
  }
  return { findings };
}

// The auditors that get an audit row from a report of their own.
const REPORTING = ['validator', 'codex', 'recheck'];

// Which of them have a report in a round: the first reports, legacy root files included, are round 1, a report named `-r<n>` is
// round n and a bare recheck is round 2. A link is not read, so it is no report. Panel and critic reports get no row.
function reportedIn(dir, id, names, legacy, round) {
  const real = (rel) => there(path.join(dir, rel)) && !isLinked(dir, rel);
  return REPORTING.filter((kind) => {
    const later = names.some((name) => {
      const m = /^(validator|codex|recheck)(?:-r(\d+))?$/.exec(name);
      if (m?.[1] !== kind || !real(`audits/${id}-${name}.md`)) return false;
      return (m[2] ? Number(m[2]) : kind === 'recheck' ? 2 : 1) === round;
    });
    return later || (round === 1 && legacy.some((m) => m[2] === kind && legacyMatch(m[1], id) && real(m[0])));
  });
}

// The rows the verdicts files of a task call for: { gaps, rounds: [{ round, finding, audit }] }. A round is a numbered
// `audits/<id>-verdicts-r<n>.md`; one with no block or a bad one is a gap and gives no row. Any other file whose name starts
// `<id>-verdicts` is a gap too: ignored, it would let the task close without its rows. Audit rows are those `findings
// --record` derives, then a zero row for each auditor with a report in the round and no line. A task with no verdicts file
// calls for nothing. Throws when a verdicts file cannot be read, or the ledger is a link out of the item.
export function findingRounds(dir, id) {
  const gaps = [];
  const rounds = [];
  const { files, names } = auditsOf(dir, id);
  const numbers = [];
  for (const file of files.filter((f) => f.startsWith(`${id}-verdicts`)).sort()) {
    const n = verdictRound(file.slice(id.length + 1));
    if (n) numbers.push(Number(n));
    else gaps.push(`audits/${file} is not a verdicts file name, name it ${id}-verdicts-r<n>.md`);
  }
  numbers.sort((a, b) => a - b);
  const legacy = legacyReports(dir);
  for (const round of numbers) {
    const rel = `audits/${id}-verdicts-r${round}.md`;
    if (isLinked(dir, rel)) {
      gaps.push(`missing ${rel}: is a link`);
      continue;
    }
    const block = mustRead(dir, rel, () => readFindings(fs.readFileSync(path.join(dir, rel), 'utf8')));
    if (block.found === false) gaps.push(`no kaizen-findings block in ${rel}`);
    else if (block.textAfter) gaps.push(`${rel}: bad kaizen-findings block: text after the block at line ${block.textAfter}`);
    else if (block.why) gaps.push(`${rel}: bad kaizen-findings line ${block.line}: ${block.why}`);
    else {
      const finding = block.findings.map((f) => ({ task: id, round, ...f }));
      const stats = findingStats(finding.map((f) => ({ kind: 'finding', ...f })), [], { task: id, round });
      const audit = finding.length ? derivedRows(stats) : [];
      for (const auditor of reportedIn(dir, id, names, legacy, round)) {
        if (!audit.some((a) => a.auditor === auditor)) audit.push({ task: id, round, auditor, reported: 0, unique: 0, confirmed: 0, refuted: 0, unproven: 0, found_confirmed: 0 });
      }
      rounds.push({ round, finding, audit });
    }
  }
  const ledger = 'metrics/ledger.jsonl';
  if (rounds.length && there(path.join(dir, ledger)) && isLinked(dir, ledger)) throw new Error(`${ledger} is a link`);
  return { gaps, rounds };
}

const COUNTS = ['reported', 'unique', 'confirmed', 'refuted', 'unproven', 'found_confirmed'];

// What the ledger rows lack of those rounds: { differing: [round], finding, audit }, with `sealed: [{ round, id }]` when a
// round has such. A round where the ledger holds a finding the block does not give, or other sources, verdict or counts for
// one it does, is differing and gets nothing: a recorded row is never overwritten. Outcome and where are free, and so are the
// counts in the audit rows of other auditor names. An audit row of any name seals the findings of its round: a sealed round
// that lacks a finding gets nothing either, each missing id in `sealed`.
export function missingRows(rounds, id, ledger) {
  const out = { differing: [], finding: [], audit: [] };
  const derived = Object.keys(loadConfig().auditor_roles ?? {}).filter((a) => !HAND_RECORDED.includes(a));
  for (const { round, finding, audit } of rounds) {
    const recorded = ledger.filter((r) => r.task === id && r.round === round);
    const latest = new Map(recorded.filter((r) => r.kind === 'finding').map((r) => [r.id, r]));
    const audits = recorded.filter((r) => r.kind === 'audit' && derived.includes(r.auditor));
    const otherFinding = [...latest.values()].some((r) => !finding.some((f) => f.id === r.id && f.sources === r.sources && f.verdict === r.verdict));
    // No row for an auditor is the same as a row of zeros.
    const otherCounts = audits.some((r) => {
      const wanted = audit.find((a) => a.auditor === r.auditor);
      return COUNTS.some((c) => r[c] !== undefined && (wanted ? wanted[c] !== undefined && wanted[c] !== r[c] : r[c] !== 0));
    });
    if (otherFinding || otherCounts) {
      out.differing.push(round);
      continue;
    }
    const lacking = finding.filter((f) => !latest.has(f.id));
    if (lacking.length && recorded.some((r) => r.kind === 'audit')) {
      (out.sealed ??= []).push(...lacking.map((f) => ({ round, id: f.id })));
      continue;
    }
    out.finding.push(...lacking);
    out.audit.push(...audit.filter((a) => !audits.some((r) => r.auditor === a.auditor)));
  }
  return out;
}

// A printed line may be pasted into a POSIX shell or into PowerShell, so one rule serves both: a value from a board, a
// folder name or a path goes inside single quotes, and one that holds any of these characters is never part of a command:
// quotes, expansions, operators, brackets, percent signs and control characters. PowerShell reads the curly single quotes
// as single quotes too.
const UNSAFE = /["'\u2018-\u201b$`;&|<>(){}%\p{Cc}]/u;
// A value printed outside a command: as it is, or, with such a character, as quoted data with each one written as its code;
// a double quote does nothing between single quotes and stays itself.
const code = (c) => (c.codePointAt(0) < 256 ? `\\x${c.codePointAt(0).toString(16).padStart(2, '0')}` : `\\u${c.codePointAt(0).toString(16)}`);
const asData = (s) => `'${String(s).replace(new RegExp(UNSAFE, 'gu'), (c) => (c === '"' ? c : code(c)))}'`;
export const shellWord = (s) => (UNSAFE.test(s) ? asData(s) : String(s));
// A value read from an audit report is text that somebody else wrote, and a printed gap may be taken as an instruction. A
// plain one, a word, a commit or a short list of ids, is printed as it is; anything else as quoted data on one line, cut short.
const PLAIN = /^[A-Za-z0-9._:-]*(?:[,;] ?[A-Za-z0-9._:-]*)*$/;
export const reportValue = (s) => (s.length <= 65 && PLAIN.test(s) ? s : asData(s.replace(/\s+/g, ' ').slice(0, 40)));
// The text of a file error for a printed line. Node ends it with the path it used, between single quotes: a path a shell
// would act on is written there as data too.
export const errorText = (err) => String(err.message).replace(/'(.*)'$/s, (quoted, p) => (UNSAFE.test(p) ? shellWord(p) : quoted)).replace(/\s+/g, ' ').trim();

// What shows that a task had something to teach, so that `none` is no answer for its lesson: a confirmed finding (a finding
// row, whose latest row holds its verdict, or an audit row that counted one), a correction batch or an owner correction.
export function signalsOf(ledger, id) {
  const mine = ledger.filter((x) => x.task === id);
  const found = findingStats(mine, [], { task: id }).groups.some((g) => g.confirmed > 0) || mine.some((x) => x.kind === 'audit' && x.confirmed > 0);
  return [found && 'finding', ...['correction', 'owner-correction'].map((kind) => mine.some((x) => x.kind === kind) && kind)].filter(Boolean);
}

// A task row that holds its estimate in minutes; 0 counts. A later row may add it to a row recorded without one.
const hasEstimate = (x) => x.kind === 'task' && typeof x.estimate?.wallMs === 'number';

// Whether the ledger's own rule takes an id for a task: the measure command refuses the word for no tag too.
function acceptedId(id) {
  if (id === 'untagged') return false;
  try { normalize('close', { task: id }); return true; } catch { return false; }
}

// Whether a row counts for the delivery of a task: every row, or for one that opened again only those written later.
const countsSince = (reopened) => (row) => reopened === undefined || Date.parse(row.time) > Date.parse(reopened);
const latestMeasure = (mine, counts) => mine.findLast((x) => x.kind === 'measure' && counts(x));

// Times are compared, and the place in the ledger when two are equal.
function isAfter(mine, a, b) {
  const time = (row) => Date.parse(row.time);
  return time(a) > time(b) || (time(a) === time(b) && mine.indexOf(a) > mine.indexOf(b));
}
const latestRework = (mine) => mine.filter((x) => REWORK.includes(x.kind)).reduce((last, x) => (!last || isAfter(mine, x, last) ? x : last), undefined);

// Why the latest measure row of a task does not stand, as { text, curable }, or undefined. mine: the rows of the task in ledger
// order. A rework row later than the measure makes it stale; a close row only records the end of the work. curable: a new
// measure would clear it. since: what follows the text for a missing row.
function measureGap(mine, measure, doneRows, since) {
  const curable = (text) => ({ text, curable: true });
  if (!measure) return curable(`no measure row${since}`);
  const rework = latestRework(mine);
  if (rework && isAfter(mine, rework, measure)) return curable(`the measure row is older than the last ${rework.kind} row`);
  // A null count carries its reason, checked next.
  if (measure.doneRows !== null && measure.doneRows < doneRows) return curable('the measure row was taken before the row was done');
  const bare = MEASURE_FIELDS.find((f) => measure[f] === null && !Object.hasOwn(measure.reasons, f));
  if (bare) return { text: `the measure row has no reason for null ${bare}` };
  return undefined;
}

// For a measure gap that a new measure would clear, what tells the stale row apart: the kind and time of the latest rework
// row, the done rows of the board and the time the task opened again. Otherwise undefined. The close hook measures by itself
// once for each such key.
export function staleMeasure(id, { ledger, doneRows, reopened }) {
  if (!acceptedId(id)) return undefined;
  const mine = ledger.filter((x) => x.task === id);
  if (!measureGap(mine, latestMeasure(mine, countsSince(reopened)), doneRows, '')?.curable) return undefined;
  const rework = latestRework(mine);
  return [rework?.kind ?? null, rework?.time ?? null, doneRows ?? null, reopened ?? null];
}

// The one owner rule of a Codex report or row: the owner is the longest board id that the name starts with, whole or followed
// by a dash. rest is what is left of the name; a name under no board id has no owner and is all rest.
export function codexOwner(name, boardIds) {
  let owner;
  for (const id of boardIds) if ((name === id || name.startsWith(`${id}-`)) && id.length > (owner?.length ?? 0)) owner = id;
  return { owner, rest: name.slice(owner?.length ?? 0) };
}

// What a done task lacks of the metrics rows the close hook asks for, each as `<what>: run <command>`, so that a refusal
// says how to clear itself; `<...>` in a command is for the reader to fill in. ledger: the rows of the item ledger. tool:
// absolute path of metrics.mjs. doneRows: how many done rows the board has for the id. reopened: when the task opened
// again, if it did; a second delivery needs its own audit, lesson and measure, so only those written later count, and the text
// for a missing one says since when. The audit command names a new round, so that no earlier round is rewritten. It marks its
// row backfilled, as it is printed for a task already done and the row is written after the work it tells of; not for a
// reopened task, whose close row stays the first one, so that the new row alone says when that delivery ended. A codex
// row is asked for only when an audit row says Codex audited: with another second auditor there is no log to record. With
// boardIds, the ids the board has a row for, the codex row of a child the task owns answers for it (see codexOwner). An id
// the ledger would refuse gets no command, as no row could be written under it, and a path a shell would act on gets the
// name to fix in place of the command. Paths are written with forward slashes, which Node reads on every system.
export function metricsGaps(dir, id, { ledger, tool, doneRows, reopened, boardIds }) {
  const noId = ['no task id the ledger accepts: fix the id in its Task cell first'];
  // An id the ledger accepts holds nothing a shell acts on.
  if (!acceptedId(id)) return noId;
  const [item, script] = [dir, tool].map((p) => p.split(path.sep).join('/'));
  const unsafe = [item, script].find((p) => UNSAFE.test(p));
  const run = (args) => (unsafe
    ? `no command is printed, first fix the folder name in ${shellWord(unsafe)}, which holds a character a shell reads`
    : `run node '${script}' ${args}`);
  const record = (rest) => run(`record '${item}' ${rest}`);
  const mine = ledger.filter((x) => x.task === id);
  const counts = countsSince(reopened);
  const audits = mine.filter((x) => x.kind === 'audit' && counts(x));
  const since = reopened === undefined ? '' : ` since the task was reopened at ${reopened}`;
  const round = 1 + mine.reduce((n, x) => (x.kind === 'audit' ? Math.max(n, x.round) : n), 0);
  const gaps = [];
  if (!mine.some(hasEstimate)) gaps.push(`no estimate in minutes: ${record(`task task='${id}' 'type=<type>' backfilled=yes 'minutes=<minutes>'`)}`);
  // A bare request for the row invites one typed for an audit nobody made, so the text rules that out before the command.
  if (!audits.length) gaps.push(`no audit row (if nobody audited the task, have it audited now; never record an audit that was not made)${since}: ${record(`audit task='${id}' round=${round} auditor=validator reported=<n> unique=<n> confirmed=<n> refuted=<n> unproven=<n>${reopened === undefined ? ' backfilled=yes' : ''}`)}`);
  const counted = (x) => x.kind === 'codex' && (x.task === id || (boardIds && codexOwner(x.task, boardIds).owner === id));
  if (audits.some((x) => x.auditor === 'codex') && !ledger.some(counted)) gaps.push(`no codex row: ${record(`codex task='${id}' round=<n> log=<file>`)}`);
  // The note is the one free text to fill in: the quotes hold its name too, so a reason typed there reaches the tool whole.
  const note = (forms) => record(`lesson task='${id}' 'note=<${forms}>'`);
  const kept = 'kaizen:FILE, project:FILE or dropped:REASON';
  // The latest lesson is the one that counts.
  const lesson = mine.findLast((x) => x.kind === 'lesson' && counts(x));
  const signals = !lesson || lesson.note === 'none' ? signalsOf(ledger, id) : [];
  if (!lesson) gaps.push(`no lesson row${since}: ${note(signals.length ? kept : `none, ${kept}`)}`);
  else if (signals.length) gaps.push(`the lesson is none but the task has a signal (${signals.join(', ')}): ${note(kept)}`);
  const unmeasured = measureGap(mine, latestMeasure(mine, counts), doneRows, since);
  if (unmeasured) gaps.push(`${unmeasured.text}: ${run(`measure '${item}' --task '${id}'`)}`);
  return gaps;
}

// Gate gaps of the audit reports found (kind -> path relative to the item folder): each report ends with a valid gate block that
// passes, and the candidates named are the one delivered by the task row. Returns detail strings.
function gateGaps(dir, found, row) {
  const out = [];
  const last = {};
  for (const [kind, rel] of Object.entries(found)) {
    const gate = readGate(dir, rel);
    if (gate.error) out.push(gate.error);
    else {
      const { status, blocking, blockers, candidate } = gate.fields;
      last[kind] = { rel, candidate };
      if (status !== 'PASS' || blocking !== 'no') out.push(`${rel} gate says status ${status}, blocking ${blocking}, blockers ${reportValue(blockers)}`);
    }
  }
  const delivered = deliveredIn(row);
  if (!delivered.length) out.push('task row names no delivered: <sha or digest>');
  else if (delivered.length > 1) out.push(`task row names ${delivered.length} delivered values`);
  else for (const { rel, candidate } of Object.values(last)) if (!sameWork(candidate, delivered[0])) out.push(`${rel} gate candidate ${candidate} is not the delivered ${delivered[0]}`);
  if (last.validator && last.codex && !sameWork(last.validator.candidate, last.codex.candidate)) out.push(`validator and codex gates name different candidates: ${last.validator.candidate} and ${last.codex.candidate}`);
  return out;
}

// Whether a model other than Codex made the second audit, which leaves no Codex log to record: no audit row names Codex,
// and either an auditor holds the word critic, or two validator rows share a round, which is how a fallback that ran as a
// validator agent is recorded. A panel row is no second auditor.
function secondWithoutCodex(audits) {
  if (audits.some((a) => /\bcodex\b/.test(a.auditor))) return false;
  const validatorRounds = audits.filter((a) => a.auditor === 'validator').map((a) => a.round);
  const twoInOneRound = new Set(validatorRounds).size < validatorRounds.length;
  return twoInOneRound || audits.some((a) => /\bcritic\b/.test(a.auditor));
}

// Gaps of one done row: [{ check, detail }]. row: all the cells of the board row, joined.
export function taskGaps(dir, id, validator, row, ledger, memory, root) {
  const gaps = [];
  const gap = (check, detail) => gaps.push({ check, detail });
  // A marker starts a word: `xtdd: n/a` is not `tdd: n/a`. Only the tdd row has one; no marker exempts the audits.
  const marker = (name) => new RegExp(`(?<![A-Za-z0-9_-])${name}:\\s*n/a`, 'i').test(validator);
  if (!/`[^`]+`/.test(validator)) gap('validator', 'the Validator cell holds no backtick-quoted command');
  const review = tierOf(dir, id, row, ledger);
  if (review.gap) gap('tier', review.gap);
  // Only a verified low tier takes the validator alone; every other task also needs the codex report and, unless another
  // model made the second audit, the codex row.
  const needsCodex = review.tier !== 'low';

  const legacy = legacyReports(dir);
  const found = {};
  for (const kind of ['validator', 'codex']) {
    const report = reportOf(dir, id, kind, legacy);
    if (report) found[kind] = report;
    else if (kind === 'validator' || needsCodex) gap('reports', `missing audits/${id}-${kind}.md`);
  }
  for (const detail of gateGaps(dir, found, row)) gap('gate', detail);

  const mine = ledger.filter((x) => x.task === id);
  const has = (kind) => mine.some((x) => x.kind === kind);
  const task = mine.find((x) => x.kind === 'task');
  if (!task) gap('ledger', 'no task row');
  else if (!mine.some(hasEstimate)) gap('ledger', 'task row has no estimate');
  if (!has('tdd') && task?.type !== 'doc/method' && !marker('tdd')) gap('ledger', 'no tdd row');
  if (!has('audit')) gap('ledger', 'no audit row');
  if (needsCodex && !has('codex') && !secondWithoutCodex(mine.filter((x) => x.kind === 'audit'))) gap('ledger', 'no codex row');
  if (!has('close')) gap('ledger', 'no close row');

  if (memory) {
    if (!memory.project) gap('memory', 'memory save not provable (no memory project)');
    else {
      const m = memoryHas(id, memory.project, root);
      if (m.error) gap('memory', m.error);
      else if (!m.found) gap('memory', `no memory whose title holds ${id} in project ${memory.project}`);
    }
  }
  return gaps;
}

// Item-level gaps. A check script that is not found is a gap, or with onMissingScript 'skip' one `skipped` entry.
function itemGaps(dir, doneDates, root, onMissingScript) {
  const gaps = [];
  let readme = null;
  // Only the header (before the first `## ` heading) counts, the same rule as the README sync.
  try { readme = /^Updated:\s*(\d{4}-\d{2}-\d{2})/m.exec(fs.readFileSync(path.join(dir, '00-README.md'), 'utf8').split(/^## /m)[0])?.[1] ?? ''; } catch { /* no README */ }
  const last = doneDates.reduce((a, b) => (b > a ? b : a), '');
  if (last) {
    if (readme === null) gaps.push({ check: 'readme', detail: 'no 00-README.md' });
    else if (readme !== last) gaps.push({ check: 'readme', detail: `README Updated is ${readme || 'missing'}, the last close is ${last}` });
  }
  let skipped;
  for (const [check, rel] of CHECK_SCRIPTS) {
    const script = path.join(root, rel);
    if (!fs.existsSync(script)) {
      if (onMissingScript === 'skip') skipped ??= { check: 'skipped', detail: `${rel} not found` };
      else gaps.push({ check, detail: `${rel} not found` });
      continue;
    }
    const r = spawnSync(process.execPath, [script, dir], { encoding: 'utf8', timeout: 10000 });
    if (r.status !== 0) gaps.push({ check, detail: `${path.basename(rel)} exit ${r.status ?? r.error?.code}: ${oneLine(r.stdout || r.stderr || r.error?.message)}` });
  }
  return skipped ? [...gaps, skipped] : gaps;
}

// The done rows of the board (first of each id), as { id, date, validator, row, width, at }, and the header width.
function readBoard(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'); } catch (e) { throw usage(`cannot read STATUS.md: ${e.message}`); }
  const cols = findColumns(text, true);
  if (!cols) throw usage('STATUS.md has no table with Task, State and Updated columns');
  const done = [];
  for (const c of cols.rows) {
    const id = taskId(c[cols.task] ?? '');
    if (id && plain(c[cols.state] ?? '') === 'done' && !done.some((d) => d.id === id)) done.push({ id, date: plain(c[cols.updated] ?? ''), validator: cols.validator >= 0 ? c[cols.validator] ?? '' : '', row: c.join(' '), width: c.length, at: done.length });
  }
  return { done, width: cells(text.split(/\r?\n/)[cols.at]).length };
}

const unknownIds = (done, ids) => { for (const id of ids) if (!done.some((d) => d.id === id)) throw usage(`unknown task id (not a done row): ${id}`); };

// Checks the done rows of an item. opts: ids (these done rows) or last (the latest N), memory ({ project } or null),
// kaizenRoot, onMissingScript ('gap' or 'skip'). Throws a usage error for a missing board, and with strict for an unknown id.
export function checkItem(dir, { ids, last, memory = null, kaizenRoot, onMissingScript = 'gap', strict = false } = {}) {
  const { done, width } = readBoard(dir);
  if (strict) unknownIds(done, ids ?? []);
  // A row with no date (often a cell shifted by an unescaped pipe) ranks oldest and is reported as an item gap.
  const dated = (d) => (DATE.test(d.date) ? d.date : '');
  let picked = ids ? done.filter((d) => ids.includes(d.id)) : done;
  if (last) picked = [...picked].sort((a, b) => (dated(a) < dated(b) ? -1 : dated(a) > dated(b) ? 1 : a.at - b.at)).slice(-last).sort((a, b) => a.at - b.at);

  const root = rootOf(kaizenRoot);
  const { rows: ledger, errors } = readLedger(dir);
  const board = done.filter((d) => !DATE.test(d.date)).map((d) => ({ check: 'board', detail: `${d.id} Updated cell is not a date${d.width === width ? '' : ` (${d.width} cells, expected ${width})`}` }));
  const bad = errors.length ? [{ check: 'ledger', detail: `${errors.length} malformed ledger line(s), first at line ${errors[0].line}` }] : [];
  return {
    tasks: picked.map((d) => ({ id: d.id, gaps: taskGaps(dir, d.id, d.validator, d.row, ledger, memory, root) })),
    item: [...board, ...bad, ...itemGaps(dir, done.map((d) => d.date).filter((d) => DATE.test(d)), root, onMissingScript)],
  };
}

function parse(argv) {
  const o = { ids: [], memory: true };
  const value = (i) => { if (i >= argv.length || argv[i].startsWith('--')) throw usage(`${argv[i - 1]} needs a value`); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--last') { o.last = value(++i); if (!/^[1-9]\d*$/.test(o.last)) throw usage('--last must be a positive integer'); o.last = Number(o.last); }
    else if (a === '--task') o.ids.push(value(++i));
    else if (a === '--memory-project') o.project = value(++i);
    else if (a === '--kaizen-root') o.kaizenRoot = value(++i);
    else if (a === '--no-memory') o.memory = false;
    else if (a === '--sync-readme') o.sync = true;
    else if (a.startsWith('--')) throw usage(`unknown option: ${a}`);
    else if (o.dir === undefined) o.dir = a;
    else throw usage(`unexpected argument: ${a}`);
  }
  if (o.dir === undefined) throw usage('missing <item-dir>');
  if (o.last && o.ids.length) throw usage('use --last or --task, not both');
  return o;
}

export function main(argv) {
  try {
    const o = parse(argv);
    unknownIds(readBoard(o.dir).done, o.ids);
    if (o.sync) console.log(`SYNC ${syncReadme(o.dir).message}`);
    const project = o.project ?? process.env.KAIZEN_MEMORY_PROJECT;
    const r = checkItem(o.dir, { ids: o.ids.length ? o.ids : undefined, last: o.last, strict: true, memory: o.memory ? { project } : null, kaizenRoot: o.kaizenRoot });
    let gaps = 0;
    for (const t of r.tasks) {
      if (!t.gaps.length) console.log(`PASS ${t.id}`);
      for (const g of t.gaps) console.log(`GAP ${t.id} ${g.check}: ${g.detail}`);
      gaps += t.gaps.length;
    }
    for (const g of r.item) console.log(`GAP item ${g.check}: ${g.detail}`);
    gaps += r.item.length;
    const name = path.basename(path.resolve(o.dir));
    console.log(gaps ? `COMPLIANCE FAIL ${name}: ${r.tasks.length} tasks, ${gaps} gaps` : `COMPLIANCE OK ${name}: ${r.tasks.length} tasks`);
    return gaps ? 1 : 0;
  } catch (e) {
    console.error(`compliance: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
