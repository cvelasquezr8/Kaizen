#!/usr/bin/env node
// surprise-audit: an auditor from another vendor checks one random Kaizen process on one random recently closed task.
// The pick comes from a recorded seed, the rule is quoted from the method file at run time, and the result is a dated
// report in the audited item. See README.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { record } from '../metrics/ledger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KAIZEN = path.resolve(HERE, '..', '..');
const RECENT = 10;

const USAGE = `usage: node surprise-audit.mjs pick [--seed N] [--items-root DIR] [--item DIR] [--task ID] [--json]
       node surprise-audit.mjs run [--seed N] [--items-root DIR] [--item DIR] [--task ID] [--sample P] [--date YYYY-MM-DD] [--timeout-min M]
       node surprise-audit.mjs report --brief FILE --verdict FILE --vendor validator
       node surprise-audit.mjs next-time [--seed N] [--now ISO]
       node surprise-audit.mjs check <item>/audits/surprise
exit: 0 ok or PASS, 4 FAIL report written, 3 Codex unavailable (FALLBACK validator), 1 error, 2 usage`;

// Processes derived from the method: each names where its rule is written and what the auditor checks.
export const CATALOG = [
  { id: 'plan-gate', name: 'Plan gate', sources: [{ file: 'CORE.md', heading: 'Planning gate (Item lane)' }, { file: 'method/plan-judge.md', heading: 'Plan judge rubric' }, { file: 'method/plan-judge.md', heading: 'When the plan judge is skipped' }],
    checks: ['The plan of this task (feature document or plan file in the item) exists and every task in it has one runnable validator command and an Expected line.',
      'A plan judge report is saved in the item and its total from `plan-lint --score` (with `--verdicts` when the report lists cutting findings) is 90 or more, or an accepted exception for this plan is recorded in the item, or the plan\'s Log records `plan judge skipped: <reason>` where the reason holds for this plan: every task corrects a finding that a finding verifier already CONFIRMED, or the plan\'s risk tier is low.',
      'Every task of the plan carries a risk flag (normal or high).'] },
  { id: 'done-means', name: 'Task close (Done means)', sources: [{ file: 'CORE.md', heading: 'Done means' }],
    checks: ['The task validator ran and its output is recorded (board Validator cell, log or a saved file).',
      'Two auditor reports exist: an independent validator and a second model that did not write the work.',
      'The finding counts are logged as "N reported, M unique, K confirmed", or the log says there were no findings.',
      'A memory save for the task close exists.',
      'The board row is done with its validator and the item log has the close entry.'] },
  { id: 'audits', name: 'Audits and finding verifier', sources: [{ file: 'method/judges.md', heading: 'Two auditors' }, { file: 'method/judges.md', heading: 'Finding verifier' }],
    checks: ['Two audit reports exist and neither auditor wrote the work.',
      'Serious findings went to the finding verifier in one batch and each got CONFIRMED, REFUTED or UNPROVEN, or the reports had no serious finding.',
      'Only CONFIRMED findings reopened the task; UNPROVEN ones are logged as follow-ups.'] },
  { id: 'ledger', name: 'Ledger rows', sources: [{ file: 'method/execution.md', heading: 'Metrics rows' }],
    checks: ['The metrics ledger has a task row for this task with its type.',
      'It has a tdd row when the task had a runnable test.',
      'It has an audit row per auditor and a codex row for each Codex audit.',
      'It has a close row for this task.'] },
  { id: 'memory', name: 'Memory save', sources: [{ file: 'CORE.md', heading: 'Memory and brain' }],
    checks: ['A memory observation names this task and is dated on or after its close (engram search, else the memory fallback folder).',
      'The item log has the close entry with the next step.'] },
  { id: 'hooks', name: 'Hooks firing', sources: [{ file: 'hooks/README.md', heading: 'Kaizen hooks' }],
    checks: ['The Kaizen hook logs have entries on the task close date (guards and instructions logs).',
      'The close meets what the task-close check enforces: the item audits folder has <task>-validator.md and <task>-codex.md.'] },
  { id: 'tools', name: 'Tool liveness', sources: [{ file: 'catalog/tools.md', heading: 'Tools catalog' }],
    checks: ['Each catalog tool whose "When to use" matches what this task did left a trace of a real run (ledger codex row, saved report, archived-sessions INDEX row, plan-lint output).',
      'No tool the catalog calls for here was replaced by a manual step without a logged reason.'] },
  { id: 'lessons', name: 'Lesson routing', sources: [{ file: 'CORE.md', heading: 'Learning' }],
    checks: ['If the task had a signal (owner correction, CONFIRMED finding, more than one fix), the log records it and names the lesson or the reason none was kept.',
      'A lesson about the method went to Kaizen (lessons/ or a skill); a lesson about the project went to the project rules or lessons.'] },
  { id: 'board-verbatim', name: 'Board verbatim rules', sources: [{ file: 'method/planning.md', heading: 'Task table' }],
    checks: ['The Task cell of this row is unchanged since the row was created (history of the board file).',
      'The done row has a validator.',
      'The state is one of done, in progress, pending, question, blocked, dropped.'] },
  { id: 'estimate', name: 'Time estimate', sources: [{ file: 'method/planning.md', heading: 'Feature document' }, { file: 'method/execution.md', heading: 'Metrics rows' }],
    checks: ['A time estimate was recorded at plan approval (ledger task row with estimate, or an Estimate line in the plan).',
      'The close reports estimate against actual.'] },
];

// Seeded 32-bit generator (mulberry32): the same seed replays the same audit.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const draw = (rng, list) => list[Math.floor(rng() * list.length)];

// The text under one heading, up to the next heading of the same or a higher level.
export function readRule(kaizen, { file, heading }) {
  let text;
  try { text = fs.readFileSync(path.join(kaizen, file), 'utf8'); } catch { throw new Error(`rule file not found: ${file}`); }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && l.replace(/^#+ /, '').trim() === heading);
  if (start < 0) throw new Error(`rule heading not found: ${file} "${heading}"`);
  const level = /^#+/.exec(lines[start])[0].length;
  let end = lines.findIndex((l, i) => i > start && /^#{1,6} /.test(l) && /^#+/.exec(l)[0].length <= level);
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

// Board rows of the first table with Task and State columns. Only the first two cells and the last one are read,
// so a pipe inside a middle cell (a validator command) cannot shift them.
export function parseBoard(text) {
  const lines = text.split(/\r?\n/);
  const split = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
  const h = lines.findIndex((l, i) => /^\s*\|/.test(l) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '') && split(l)[0] === 'Task' && split(l)[1] === 'State');
  if (h < 0) return [];
  const rows = [];
  for (let i = h + 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
    const c = split(lines[i]);
    const id = c[0].split(/\s+/).map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')).find((w) => /^[A-Za-z]+[-._]?\d[A-Za-z0-9._-]*$/.test(w));
    if (id) rows.push({ id, state: c[1], updated: c[c.length - 1], line: i + 1, text: lines[i] });
  }
  return rows;
}

const readBoard = (dir) => { try { return parseBoard(fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8')); } catch { return []; } };
// The newest closed tasks first: by the Updated date, then by later board position.
function recentDone(dir) {
  const done = readBoard(dir).filter((r) => r.state === 'done');
  const date = (r) => (/\d{4}-\d\d-\d\d/.exec(r.updated) ?? [''])[0];
  return done.map((r, i) => ({ r, i })).sort((a, b) => date(b.r).localeCompare(date(a.r)) || b.i - a.i).slice(0, RECENT).map((x) => x.r);
}

class Usage extends Error {}

export function pick({ seed, itemsRoot, item, task, rng = mulberry32(seed) }) {
  const process_ = draw(rng, CATALOG);
  let dirs;
  if (item) dirs = [path.resolve(item)];
  else {
    if (!itemsRoot) throw new Usage('no items root: pass --items-root or set KAIZEN_ITEMS_ROOT');
    let names;
    try { names = fs.readdirSync(itemsRoot, { withFileTypes: true }); } catch { throw new Usage(`items root not found: ${itemsRoot}`); }
    dirs = names.filter((e) => e.isDirectory() && /^\d{3} - /.test(e.name)).map((e) => path.join(itemsRoot, e.name)).sort();
  }
  if (task) {
    if (!item) throw new Usage('--task needs --item');
    const row = readBoard(dirs[0]).find((r) => r.id === task && r.state === 'done');
    if (!row) throw new Usage(`task ${task} is not a done row of ${dirs[0]}`);
    return { seed, process: process_.id, itemDir: dirs[0], item: path.basename(dirs[0]), task: row.id, row };
  }
  const candidates = dirs.map((d) => ({ d, rows: recentDone(d) })).filter((c) => c.rows.length > 0);
  if (!candidates.length) throw new Usage('no closed task in any active item');
  const c = draw(rng, candidates);
  const row = draw(rng, c.rows);
  return { seed, process: process_.id, itemDir: c.d, item: path.basename(c.d), task: row.id, row };
}

// Uniform in [now + 1 h, now + 24 h].
export function nextTime(rng, now = new Date()) {
  return new Date(Math.ceil(now.getTime() / 1000) * 1000 + 3600e3 + Math.floor(rng() * 23 * 3600) * 1000);
}
const pad = (n) => String(n).padStart(2, '0');
function localIso(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
const today = () => localIso(new Date()).slice(0, 10);

export function buildBrief(sel, kaizen = KAIZEN) {
  const entry = CATALOG.find((c) => c.id === sel.process);
  const rules = entry.sources.map((s) => `Source: \`${s.file}\`, heading "${s.heading}" (Kaizen at ${kaizen})\n\n${readRule(kaizen, s).split('\n').map((l) => `> ${l}`).join('\n')}`);
  const d = sel.itemDir;
  const auditsDir = path.join(d, 'audits');
  const found = fs.existsSync(auditsDir) ? fs.readdirSync(auditsDir).filter((f) => f.startsWith(`${sel.task}-`)) : [];
  const taskDir = path.join(d, sel.task.toLowerCase());
  const meta = { seed: sel.seed, process: sel.process, item: sel.item, itemDir: d, task: sel.task, date: sel.date, base: sel.base };
  return [
    `<!-- surprise-audit ${JSON.stringify(meta)} -->`,
    `# Surprise audit brief: ${entry.name}`,
    '',
    `You are an external auditor of the Kaizen working method, from another vendor. Seed ${sel.seed} picked this process and this task at random; nobody chose them.`,
    'Read-only: change nothing, write no file, run only commands that read.',
    '',
    '## Written rule',
    '',
    rules.join('\n\n'),
    '',
    '## Task under audit',
    '',
    `Item folder: ${d}`,
    `Board row (STATUS.md line ${sel.row.line}):`,
    '',
    sel.row.text,
    '',
    '## Where the evidence should be',
    '',
    `- Board: ${path.join(d, 'STATUS.md')} (row above) and its history (\`git log -p\` in the repo that holds the item, when versioned).`,
    `- Item log: ${path.join(d, 'TODO.md')}, lines that name ${sel.task}.`,
    `- Task folder: ${taskDir}${fs.existsSync(taskDir) ? '' : ' (not present)'}, and plan or report files that name ${sel.task}.`,
    `- Audit reports: ${auditsDir}${path.sep}${sel.task}-*.md (present: ${found.length ? found.join(', ') : 'none'}).`,
    `- Metrics ledger: ${path.join(d, 'metrics', 'ledger.jsonl')}, rows with "task":"${sel.task}".`,
    `- Memory: \`engram search "${sel.task}"\` when the engram CLI is on PATH, else the memory fallback folder (KAIZEN_MEMORY_DIR).`,
    `- Hook logs: ${path.join(os.homedir(), '.claude', 'kaizen', 'logs')} (*.jsonl).`,
    `- Archived sessions: ${path.join(d, 'archived-sessions', 'INDEX.md')}.`,
    '',
    '## Checks',
    '',
    ...entry.checks.map((c, i) => `${i + 1}. ${c}`),
    '',
    '## Answer format',
    '',
    'For each check, one line: `CHECK n: PASS|FAIL - <evidence: path:line, or the command you ran and its result>`.',
    'Missing or unreadable evidence is FAIL. A check that does not apply to this task is PASS with the reason.',
    'Last line: `VERDICT: PASS|FAIL` (FAIL when any check fails).',
    '',
  ].join('\n');
}

// The header is trusted only where it agrees with the brief's own file name and folder: the report is written next
// to the brief, inside <item>/audits/surprise, never where the header points.
const readMeta = (brief) => {
  let text;
  try { text = fs.readFileSync(brief, 'utf8'); } catch { throw new Usage(`brief not found: ${brief}`); }
  const m = /^<!-- surprise-audit (\{.*\}) -->/.exec(text);
  let meta;
  try { meta = JSON.parse(m[1]); } catch { throw new Usage(`not a surprise-audit brief: ${brief}`); }
  const abs = path.resolve(brief);
  const base = path.basename(abs).replace(/\.brief\.md$/, '');
  const itemDir = path.resolve(path.dirname(abs), '..', '..');
  const ok = meta && meta.base === base && /^\d{4}-\d\d-\d\d-[a-z-]+(-\d+)?$/.test(base) && base.startsWith(`${meta.date}-${meta.process}`)
    && CATALOG.some((c) => c.id === meta.process) && Number.isInteger(meta.seed) && /^[A-Za-z]+[-._]?\d[A-Za-z0-9._-]*$/.test(String(meta.task))
    && path.basename(path.dirname(abs)) === 'surprise' && path.basename(path.dirname(path.dirname(abs))) === 'audits';
  if (!ok) throw new Usage(`brief header does not match its file: ${brief}`);
  return { ...meta, itemDir, item: path.basename(itemDir) };
};

// expected = the number of checks the brief asked for. Each must be answered once, in any order, with evidence.
export function parseVerdict(text, expected) {
  const checks = [];
  let verdict = null;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.replace(/[*`]/g, '').trim();
    let m;
    if ((m = /^CHECK\s+(\d+)\s*:\s*(PASS|FAIL)\b\s*[-:–—]?\s*(.*)$/i.exec(l))) {
      const ok = m[2].toUpperCase() === 'PASS';
      checks.push({ n: Number(m[1]), ok, evidence: m[3].trim(), line: `CHECK ${m[1]}: ${ok ? 'PASS' : 'FAIL'} - ${m[3].trim()}` });
    } else if ((m = /^VERDICT\s*:\s*(PASS|FAIL)\b/i.exec(l))) verdict = m[1].toUpperCase();
  }
  // Fail closed: no verdict, or a check that is missing, repeated, invented or without evidence, is an unusable answer.
  const nums = checks.map((c) => c.n).sort((a, b) => a - b);
  const complete = nums.length === expected && nums.every((n, i) => n === i + 1) && checks.every((c) => c.evidence);
  if (!verdict || !complete) return { checks, verdict: 'ERROR' };
  return { checks, verdict: checks.some((c) => !c.ok) ? 'FAIL' : verdict };
}

const surpriseDir = (itemDir) => path.join(itemDir, 'audits', 'surprise');
// Creates the brief with an exclusive flag, so two runs on the same day can never share a base name.
function reserveBrief(itemDir, date, proc, content) {
  const dir = surpriseDir(itemDir);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; ; i++) {
    const base = `${date}-${proc}${i > 1 ? `-${i}` : ''}`;
    if (fs.existsSync(path.join(dir, `${base}.md`))) continue;
    try {
      fs.writeFileSync(path.join(dir, `${base}.brief.md`), content(base), { flag: 'wx' });
      return base;
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

// Writes the report, its INDEX row, and on FAIL the escaped ledger row and the board row to print. Returns the exit code.
function finish(meta, output, vendor, duration, invocation) {
  const entry = CATALOG.find((c) => c.id === meta.process);
  const { checks, verdict } = parseVerdict(output, entry.checks.length);
  const dir = surpriseDir(meta.itemDir);
  const file = `${meta.base}.md`;
  const rel = `audits/surprise/${file}`;
  const report = [
    `# Surprise audit: ${entry.name}`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Date | ${meta.date} |`,
    `| Seed | ${meta.seed} |`,
    `| Process | ${meta.process} (${entry.name}) |`,
    `| Rule | ${entry.sources.map((s) => `${s.file} "${s.heading}"`).join('; ')} |`,
    `| Item | ${meta.item} |`,
    `| Task | ${meta.task} |`,
    `| Vendor | ${vendor} |`,
    `| Invocation | ${invocation.replace(/\|/g, '\\|')} |`,
    `| Brief | ${meta.base}.brief.md |`,
    `| Duration | ${duration} |`,
    `| Verdict | ${verdict} |`,
    '',
    '## Checks',
    '',
    ...(checks.length ? checks.map((c) => `- ${c.line}`) : ['- none parsed']),
    '',
    '## Auditor output',
    '',
    '~~~text',
    output.trim(),
    '~~~',
    '',
  ].join('\n');
  fs.mkdirSync(dir, { recursive: true });
  try { fs.writeFileSync(path.join(dir, file), report, { flag: 'wx' }); } catch (e) {
    if (e.code === 'EEXIST') throw new Usage(`report already written, nothing changed: ${path.join(dir, file)}`);
    throw e;
  }
  const index = path.join(dir, 'INDEX.md');
  if (!fs.existsSync(index)) fs.writeFileSync(index, '# Surprise audits\n\n| Date | Seed | Process | Task | Vendor | Verdict | Report |\n| --- | --- | --- | --- | --- | --- | --- |\n');
  fs.appendFileSync(index, `| ${meta.date} | ${meta.seed} | ${meta.process} | ${meta.task} | ${vendor.split(' ')[0]} | ${verdict} | [${file}](${file}) |\n`);
  console.log(`surprise-audit: VERDICT ${verdict} -> ${path.join(dir, file)}`);
  if (verdict === 'ERROR') { console.error(`surprise-audit: the auditor answer is unusable (it needs CHECK 1..${entry.checks.length}, each with evidence, and a VERDICT); no ledger row written`); return 1; }
  if (verdict === 'PASS') return 0;
  record(meta.itemDir, 'escaped', { task: meta.task, note: `surprise audit ${meta.process} failed: ${rel}` });
  const failed = checks.filter((c) => !c.ok).map((c) => `check ${c.n}`).join(', ');
  console.log(`| 🆕 SA-${meta.base} Surprise audit failed: ${meta.process} on ${meta.task} | pending | | new; ${rel}; ${failed} failed | ${meta.date} |`);
  return 4;
}

const codexArgs = (itemDir, rawFile) => [path.join(KAIZEN, 'tools', 'codex-audit', 'codex-audit.mjs'), '-s', 'read-only', '-C', itemDir, '--skip-git-repo-check', '-o', rawFile, '-'];

// Runs the codex-audit wrapper with the brief on stdin; kills the whole process tree at the timeout.
function runCodex(brief, itemDir, rawFile, timeoutMs) {
  return new Promise((resolve) => {
    const args = codexArgs(itemDir, rawFile);
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    let err = '';
    let timedOut = false;
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
      else try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, err, timedOut }); });
    child.stdin.end(brief);
  });
}

function parseArgs(argv) {
  const o = { _: [] };
  const valued = new Set(['--seed', '--items-root', '--item', '--task', '--sample', '--date', '--timeout-min', '--brief', '--verdict', '--vendor', '--now']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (valued.has(a)) { if (i + 1 >= argv.length) throw new Usage(`${a} needs a value`); o[a.slice(2)] = argv[++i]; }
    else if (a.startsWith('--')) throw new Usage(`unknown option: ${a}`);
    else o._.push(a);
  }
  return o;
}
function seedOf(o) {
  if (o.seed === undefined) return crypto.randomInt(0, 2 ** 31);
  if (!/^\d+$/.test(o.seed) || Number(o.seed) >= 2 ** 32) throw new Usage(`--seed must be an integer from 0 to 4294967295: ${o.seed}`);
  return Number(o.seed);
}
const itemsRootOf = (o) => o['items-root'] ?? process.env.KAIZEN_ITEMS_ROOT;

function check(dir) {
  const itemDir = path.resolve(dir, '..', '..');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d-.+\.md$/.test(f) && !f.endsWith('.brief.md')).sort() : [];
  const index = fs.existsSync(path.join(dir, 'INDEX.md')) ? fs.readFileSync(path.join(dir, 'INDEX.md'), 'utf8') : '';
  let ledger = '';
  try { ledger = fs.readFileSync(path.join(itemDir, 'metrics', 'ledger.jsonl'), 'utf8'); } catch { /* no ledger yet */ }
  const escaped = ledger.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((r) => r.kind === 'escaped');
  const problems = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const field = (k) => (new RegExp(`^\\| ${k} \\| (.*) \\|$`, 'm').exec(text) ?? [])[1];
    const bad = (why) => problems.push(`${f}: ${why}`);
    if (!/^\d+$/.test(field('Seed') ?? '')) bad('no Seed');
    if (!CATALOG.some((c) => (field('Process') ?? '').startsWith(`${c.id} `))) bad('no known Process');
    if (!field('Rule')) bad('no Rule');
    if (!field('Task')) bad('no Task');
    let meta = null;
    try { meta = readMeta(path.join(dir, field('Brief') ?? '-')); } catch { /* reported below */ }
    if (!meta) bad('Brief file missing or not a brief');
    else if (String(meta.seed) !== field('Seed') || meta.task !== field('Task') || !(field('Process') ?? '').startsWith(`${meta.process} `)) bad('Brief header does not match Seed, Process and Task');
    const vendor = field('Vendor') ?? '';
    const invocation = field('Invocation') ?? '';
    if (vendor.startsWith('codex')) {
      if (!/^\d+ s$/.test(field('Duration') ?? '')) bad('codex run without a Duration in seconds');
      if (!new RegExp(`codex-audit\\.mjs"? -s read-only -C .+ --skip-git-repo-check -o .+ - < ${(field('Brief') ?? '').replace(/[.]/g, '\\.')}$`).test(invocation)) bad('Invocation is not the codex-audit command on this brief');
    } else if (vendor.startsWith('validator')) {
      if (!/^validator agent on the brief; answer .+/.test(invocation)) bad('Invocation is not a validator answer');
    } else bad('Vendor is not codex or validator');
    // The verdict and the CHECK lines must be what the auditor's own answer says.
    const entry = CATALOG.find((c) => (field('Process') ?? '').startsWith(`${c.id} `));
    const out = /^## Auditor output\r?\n\r?\n~~~text\r?\n([\s\S]*?)\r?\n~~~/m.exec(text);
    const verdict = field('Verdict');
    if (!out || !entry) bad('no auditor output section');
    else {
      const parsed = parseVerdict(out[1], entry.checks.length);
      const lines = text.split(/\r?\n/).filter((l) => /^- CHECK \d+: /.test(l)).map((l) => l.slice(2));
      if (parsed.verdict !== verdict) bad(`Verdict ${verdict} is not what the auditor output gives (${parsed.verdict})`);
      if (parsed.verdict !== 'ERROR' && lines.join('\n') !== parsed.checks.map((c) => c.line).join('\n')) bad('CHECK lines differ from the auditor output');
    }
    if (verdict === 'ERROR') bad('ERROR report: the auditor answer was unusable; run again or remove it');
    const row = `| ${field('Date')} | ${field('Seed')} | ${(field('Process') ?? '').split(' ')[0]} | ${field('Task')} | ${vendor.split(' ')[0]} | ${verdict} | [${f}](${f}) |`;
    const rows = index.split(/\r?\n/).filter((l) => l.includes(`[${f}](${f})`));
    if (rows.length !== 1 || rows[0].trim() !== row) bad('no single INDEX row matching the report');
    if (verdict === 'FAIL' && !escaped.some((r) => r.task === field('Task') && String(r.note).includes(f))) bad('FAIL without an escaped ledger row');
  }
  if (!files.length) problems.push('no surprise report');
  for (const p of problems) console.log(`surprise-audit: ${p}`);
  console.log(problems.length ? `SURPRISE REPORTS FAIL ${problems.length} problem(s) in ${files.length} report(s)` : `SURPRISE REPORTS OK ${files.length}`);
  return problems.length ? 1 : 0;
}

async function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  if (cmd === 'pick') {
    const sel = pick({ seed: seedOf(o), itemsRoot: itemsRootOf(o), item: o.item, task: o.task });
    const out = { seed: sel.seed, process: sel.process, item: sel.item, task: sel.task, line: sel.row.line };
    console.log(o.json ? JSON.stringify(out) : `surprise-audit: seed=${out.seed} process=${out.process} item=${out.item} task=${out.task}`);
    return 0;
  }
  if (cmd === 'next-time') {
    const now = o.now === undefined ? new Date() : new Date(o.now);
    if (Number.isNaN(now.getTime())) throw new Usage(`--now is not a date: ${o.now}`);
    const seed = seedOf(o);
    console.log(localIso(nextTime(mulberry32(seed), now)));
    console.error(`surprise-audit: seed=${seed}`);
    return 0;
  }
  if (cmd === 'check') {
    if (!o._[1]) throw new Usage('check needs the audits/surprise folder');
    return check(path.resolve(o._[1]));
  }
  if (cmd === 'report') {
    if (!o.brief || !o.verdict || o.vendor !== 'validator') throw new Usage('report needs --brief, --verdict and --vendor validator');
    const meta = readMeta(o.brief);
    return finish(meta, fs.readFileSync(o.verdict, 'utf8'), 'validator (Codex fallback)', 'n/a (validator agent)', `validator agent on the brief; answer ${path.resolve(o.verdict)}`);
  }
  if (cmd === 'run') {
    const seed = seedOf(o);
    const rng = mulberry32(seed);
    if (o.sample !== undefined) {
      const p = Number(o.sample);
      if (!/^\d*\.?\d+$/.test(o.sample) || !(p > 0 && p <= 1)) throw new Usage(`--sample must be in (0, 1]: ${o.sample}`);
      const x = rng();
      if (x >= p) { console.log(`surprise-audit: skipped (sample ${o.sample}, draw ${x.toFixed(6)})`); return 0; }
    }
    const date = o.date ?? today();
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Usage(`--date must be YYYY-MM-DD: ${date}`);
    const timeoutMin = o['timeout-min'] === undefined ? 30 : Number(o['timeout-min']);
    if (!(timeoutMin > 0)) throw new Usage(`--timeout-min must be a positive number: ${o['timeout-min']}`);
    const sel = pick({ seed, itemsRoot: itemsRootOf(o), item: o.item, task: o.task, rng });
    // Build once before reserving a name, so a missing rule heading leaves nothing behind.
    try { buildBrief({ ...sel, date, base: 'probe' }); } catch (e) { throw new Usage(e.message); }
    let brief;
    const base = reserveBrief(sel.itemDir, date, sel.process, (b) => (brief = buildBrief({ ...sel, date, base: b })));
    const meta = { ...sel, date, base };
    console.log(`surprise-audit: seed=${seed} process=${sel.process} item=${sel.item} task=${sel.task}`);
    const briefFile = path.join(surpriseDir(sel.itemDir), `${base}.brief.md`);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'surprise-audit-'));
    const raw = path.join(tmpDir, 'auditor.md');
    const t0 = Date.now();
    const r = await runCodex(brief, sel.itemDir, raw, timeoutMin * 60e3);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (r.code !== 0 || r.timedOut) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (r.timedOut) { console.error(`surprise-audit: timeout after ${timeoutMin} min; no report written`); return 1; }
    if (r.code === 3) {
      console.log(`surprise-audit: FALLBACK validator ${briefFile}`);
      console.log(`surprise-audit: give that brief to the validator agent, save its answer, then: node ${path.join(HERE, 'surprise-audit.mjs')} report --brief "${briefFile}" --verdict <answer file> --vendor validator`);
      return 3;
    }
    if (r.code !== 0) { process.stderr.write(r.err); console.error(`surprise-audit: codex-audit exited ${r.code}; no report written`); return 1; }
    const account = (/codex-audit: account=(\S+)/.exec(r.err) ?? [])[1];
    let output = '';
    try { output = fs.readFileSync(raw, 'utf8'); } catch { /* empty answer is an ERROR report */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return finish(meta, output, `codex${account ? ` (account=${account})` : ''}`, `${secs} s`, `node ${codexArgs(sel.itemDir, raw).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')} < ${base}.brief.md`);
  }
  throw new Usage(cmd ? `unknown command: ${cmd}` : 'no command');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    if (e instanceof Usage) { console.error(`surprise-audit: ${e.message}\n${USAGE}`); process.exitCode = 2; }
    else { console.error(`surprise-audit: ${e.stack ?? e}`); process.exitCode = 1; }
  });
}
