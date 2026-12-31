#!/usr/bin/env node
// Factory metrics CLI. One command per task; this file only dispatches.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readSession, formatText, isOvercount } from './session.mjs';
import { TYPES, main as record } from './ledger.mjs';
import { buildReport } from './report.mjs';
import { run as runFindings } from './findings.mjs';
import { run as runRuns } from './runs.mjs';
import { readHistory, formatHistory } from './history.mjs';
import { loadTasks, typedTasks, buildEstimate, formatEstimate, recordPlanEstimate, recordPlanApproval } from './estimate.mjs';
import { boardCheck } from './board-check.mjs';
import { isStartTime, writeBaselines } from './baseline.mjs';

// Written out here, not imported: week.mjs needs the repository, and the installed copy prints this text too.
const WEEK_ARGS = 'node metrics.mjs week --out <dir> [--from <iso>] [--to <iso>] [--split <iso>] [--root <items-root>] [--claude-home <dir>]... [--codex-home <dir>]... [--config <file>] [--notes <file>] [--again]';

const USAGE = [
  'usage: node metrics.mjs session <session-id|file.jsonl> [--claude-home <dir>] [--json] [--check-cost]',
  '       node metrics.mjs record <item-dir> <kind> key=value ...',
  '       node metrics.mjs report <item-dir> [--close] [--judge-item <name>] [--claude-home <dir>] [--out <file>] [--plan <plan.md>]',
  '       node metrics.mjs history [--json] [--root <items-root>] [--claude-home <dir>]',
  '       node metrics.mjs estimate <plan.md|tasks.json> [--json] [--header] [--root <items-root>] [--claude-home <dir>]',
  '       node metrics.mjs estimate <plan.md> --header --type <type> [--root <items-root>] [--claude-home <dir>]',
  '       node metrics.mjs estimate <plan.md> --record <item-dir> --task <id> --type <type> [--row <Tn>] [--base <sha>] [--risk <normal|high>]',
  '                [--quote "<owner words>" [--repo <dir>] [--wsl <distro>] [--mode single|hub-worker|hub-paralelo|hub-orquestador]]',
  '       node metrics.mjs findings <item-dir> [--task <id>] [--round <n>] [--json] [--record]',
  '       node metrics.mjs runs <item-dir> [--task <id>] [--json]',
  '       node metrics.mjs board-check <item-dir>',
  '       node metrics.mjs baseline <items-root> --since <ISO time with offset>',
  '       node metrics.mjs measure <item-dir> --task <id> [--claude-home <dir>]... [--reason <field>=<text>]...',
  `       ${WEEK_ARGS}`,
].join('\n');

// A value option takes the next argument unless it is missing or itself an option (undefined = usage error).
const optValue = (v) => (v === undefined || v.startsWith('--') ? undefined : v);

async function session(args) {
  let claudeHome;
  let json = false;
  let check = false;
  let target;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--claude-home') claudeHome = optValue(args[++i]);
    else if (args[i] === '--json') json = true;
    else if (args[i] === '--check-cost') check = true;
    else if (args[i].startsWith('--') || target) { console.error(USAGE); return 1; }
    else target = args[i];
  }
  if (!target || (args.includes('--claude-home') && !claudeHome)) { console.error(USAGE); return 1; }
  let s;
  try { s = await readSession(target, claudeHome ? { claudeHome } : {}); } catch (e) { console.error(e.message); return 1; }
  console.log(json ? JSON.stringify(s, null, 2) : formatText(s));
  return check && s.costCheck.some(isOvercount) ? 1 : 0;
}

async function report(args) {
  const opts = {};
  let dir;
  const value = { '--judge-item': 'judgeItem', '--claude-home': 'claudeHome', '--out': 'out', '--plan': 'plan' };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--close') opts.close = true;
    else if (Object.hasOwn(value, args[i])) {
      const key = value[args[i]];
      opts[key] = optValue(args[++i]);
      if (opts[key] === undefined) { console.error(USAGE); return 1; }
    }
    else if (args[i].startsWith('--') || dir) { console.error(USAGE); return 1; }
    else dir = args[i];
  }
  if (!dir) { console.error(USAGE); return 1; }
  try {
    const { file, setting } = await buildReport(dir, opts);
    console.log([`wrote ${file}`, ...(setting?.lines ?? [])].join('\n'));
    return setting && !setting.ok ? 1 : 0;
  } catch (e) { console.error(e.message); return 1; }
}

async function history(args) {
  const opts = { root: process.env.KAIZEN_ITEMS_ROOT };
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--root' || args[i] === '--claude-home') {
      const key = args[i] === '--root' ? 'root' : 'claudeHome';
      opts[key] = optValue(args[++i]);
      if (opts[key] === undefined) { console.error(USAGE); return 1; }
    } else { console.error(USAGE); return 1; }
  }
  if (!opts.root) { console.error(USAGE); return 1; }
  try {
    const h = await readHistory(opts);
    console.log(json ? JSON.stringify(h, null, 2) : formatHistory(h));
    return 0;
  } catch (e) { console.error(e.message); return 1; }
}

async function estimate(args) {
  const opts = { root: process.env.KAIZEN_ITEMS_ROOT };
  let json = false;
  let header = false;
  let file;
  const rec = {};
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    // A repeated option of this command is refused before anything is read or written.
    if (args[i].startsWith('--') && seen.has(args[i])) { console.error(`repeated option: ${args[i]}`); return 2; }
    seen.add(args[i]);
    if (args[i] === '--json') json = true;
    else if (args[i] === '--header') header = true;
    else if (['--record', '--task', '--type', '--row', '--base', '--risk', '--quote', '--repo', '--wsl', '--mode'].includes(args[i])) rec[args[i].slice(2)] = optValue(args[++i]);
    else if (args[i] === '--root' || args[i] === '--claude-home') {
      const key = args[i] === '--root' ? 'root' : 'claudeHome';
      opts[key] = optValue(args[++i]);
      if (opts[key] === undefined) { console.error(USAGE); return 1; }
    } else if (args[i].startsWith('--') || file) { console.error(USAGE); return 1; }
    else file = args[i];
  }
  const recording = 'record' in rec;
  // --repo and --wsl say where the approval of --quote goes, and --mode what it keeps, so they mean nothing without it.
  const badApproval = () => ('quote' in rec ? !rec.quote?.trim() : 'repo' in rec || 'wsl' in rec || 'mode' in rec);
  // Without --record the one option of a record that means something is the type of the header line.
  const typed = header && Object.keys(rec).join() === 'type' && TYPES.includes(rec.type);
  if (!file || (json && header) || (recording ? !(rec.record && rec.task && rec.type) || ['row', 'base', 'risk', 'repo', 'wsl', 'mode'].some((k) => k in rec && !rec[k]) || badApproval() : (Object.keys(rec).length && !typed) || !opts.root)) { console.error(USAGE); return 1; }
  if (recording) {
    // The approval is approve-work's own. It is loaded, and its usage rules asked, before anything is written.
    const approval = 'quote' in rec ? await import('../approve-work/approve-work.mjs') : undefined;
    if (approval) {
      try {
        if ('wsl' in rec) approval.checkWsl(rec.repo ?? process.cwd(), rec.wsl);
        approval.checkMode(rec.mode);
      } catch (e) { console.error(`${e.message}\n${USAGE}`); return 1; }
    }
    try { console.log(recordPlanEstimate(file, rec.record, rec.task, rec.type, { row: rec.row, base: rec.base, risk: rec.risk })); } catch (e) { console.error(e.message); return e.code === 'REFUSED' ? 2 : 1; }
    return approval ? recordPlanApproval(approval, file, rec) : 0;
  }
  try {
    const { tasks, skipped } = typed ? { tasks: typedTasks(file, rec.type), skipped: [] } : loadTasks(file);
    for (const id of skipped) console.error(`skip ${id}: no known type`);
    if (!tasks.length) { console.error('no tasks with a known type'); return 1; }
    const e = await buildEstimate(tasks, opts);
    console.log(json ? JSON.stringify(e, null, 2) : formatEstimate(e, { header }));
    return 0;
  } catch (e) { console.error(e.message); return 1; }
}

function findings(args) {
  const opts = {};
  let dir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') opts.json = true;
    else if (args[i] === '--record') opts.record = true;
    else if (args[i] === '--task' || args[i] === '--round') {
      const v = optValue(args[++i]);
      if (v === undefined || (args[i - 1] === '--round' && !(/^\d+$/.test(v) && Number(v) >= 1))) { console.error(USAGE); return 1; }
      opts[args[i - 1].slice(2)] = args[i - 1] === '--round' ? Number(v) : v;
    } else if (args[i].startsWith('--') || dir) { console.error(USAGE); return 1; }
    else dir = args[i];
  }
  if (!dir || (opts.record && (opts.task === undefined || opts.round === undefined))) { console.error(USAGE); return 1; }
  return runFindings(dir, opts);
}

function runs(args) {
  const opts = {};
  let dir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') opts.json = true;
    else if (args[i] === '--task') {
      opts.task = optValue(args[++i]);
      if (opts.task === undefined) { console.error(USAGE); return 1; }
    } else if (args[i].startsWith('--') || dir) { console.error(USAGE); return 1; }
    else dir = args[i];
  }
  if (!dir) { console.error(USAGE); return 1; }
  return runRuns(dir, opts);
}

function board(args) {
  if (args.length !== 1 || args[0].startsWith('--')) { console.error(USAGE); return 1; }
  return boardCheck(args[0]);
}

async function baseline(args) {
  const [root, flag, since] = args;
  if (args.length !== 3 || root.startsWith('--') || flag !== '--since' || !isStartTime(since)) { console.error(USAGE); return 1; }
  // The command states what was done before a time: a worker does not state it, and a later time has nothing to state yet.
  if (process.env.KAIZEN_ROLE === 'worker') { console.error('baseline: not run from a worker pane'); return 1; }
  if (Date.parse(since) > Date.now()) { console.error('baseline: the start is in the future'); return 1; }
  const { errorText, shellWord } = await import('../compliance/compliance.mjs');
  let out;
  try { out = writeBaselines(root, since); } catch (e) { console.error(`baseline: ${errorText(e)}`); return 1; }
  for (const { name, error } of out.failed) console.error(`baseline: ${shellWord(name)} not written: ${errorText(error)}`);
  console.log(`BASELINES ${out.written} of ${out.boards}`);
  return out.failed.length ? 1 : 0;
}

// week.mjs reads checks/, which the installer does not copy, so this command loads it, through report-results.mjs, only where that folder is.
async function week(args) {
  if (!fs.existsSync(new URL('../../checks', import.meta.url))) { console.error('week: runs from the Kaizen repository only'); return 1; }
  return (await import('../daily/report-results.mjs')).weekly(args);
}

export async function main(argv) {
  switch (argv[0]) {
    case 'session': return session(argv.slice(1));
    case 'record': return record(argv.slice(1));
    case 'report': return report(argv.slice(1));
    case 'history': return history(argv.slice(1));
    case 'estimate': return estimate(argv.slice(1));
    case 'findings': return findings(argv.slice(1));
    case 'runs': return runs(argv.slice(1));
    case 'week': return week(argv.slice(1));
    case 'board-check': return board(argv.slice(1));
    case 'baseline': return baseline(argv.slice(1));
    case 'measure': return (await import('./measure.mjs')).main(argv.slice(1));
    default: console.error(USAGE); return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
