// Measures one finished task from the item ledger and the session transcripts, and writes one `measure` row: real and
// active time, tokens, costs and audit counts. Nobody types those numbers: one that cannot be measured is null and carries
// the reason, taken from this tool when it can prove the cause and from --reason otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { findColumns } from '../../hooks/lib/board-rows.mjs';
import { errorText, shellWord } from '../compliance/compliance.mjs';
import { boardIds, doneCounts } from './baseline.mjs';
import { actualWallMs, MEASURE_FIELDS, normalize, readLedger, recordMeasure, REWORK } from './ledger.mjs';
import { taskScores } from './score.mjs';
import { loadConfig, readSession } from './session.mjs';

const USAGE = 'usage: node metrics.mjs measure <item-dir> --task <id> [--claude-home <dir>]... [--reason <field>=<text>]...';
// Untagged subagents, Codex files or log commands listed in a refusal; an item can have hundreds.
const LISTED = 20;
const tool = fileURLToPath(new URL('./metrics.mjs', import.meta.url));

const refuse = (m) => Object.assign(new Error(m), { code: 'REFUSED' });
const sumOf = (list, of) => list.reduce((n, x) => n + of(x), 0);

// Null when there is nothing there; any other failure is a read error.
const statOf = (file) => {
  try { return fs.statSync(file); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
};
const isThere = (file) => Boolean(statOf(file)?.isFile());
const hasProjects = (home) => Boolean(statOf(path.join(home, 'projects'))?.isDirectory());

// The CLI worker panes keep their transcripts in a profile folder of their own; one that never held a session is left out.
function defaultHomes() {
  const [main, worker] = ['.claude', '.claude-worker'].map((n) => path.join(os.homedir(), n));
  return hasProjects(worker) ? [main, worker] : [main];
}

const namesIn = (dir) => {
  try { return fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
};
const subagentsOf = (file) => path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
const agentFile = (file, id) => (id === 'main' ? file : path.join(subagentsOf(file), `agent-${id}.jsonl`));
const writtenAt = (file) => fs.statSync(file).mtimeMs;

// The transcript of a recorded session, from the first home that holds it; null when none does. A folder that cannot be
// read is an error: it must not pass for a transcript that is gone.
function findTranscript(id, homes) {
  // The id becomes part of a path: one that could name another file or folder is not looked for.
  if (/[/\\:\0]/.test(id) || id.includes('..')) return null;
  for (const home of homes) {
    const root = path.join(home, 'projects');
    const hits = namesIn(root).map((d) => path.join(root, d, `${id}.jsonl`)).filter(isThere);
    if (hits.length > 1) throw new Error(`${hits.length} transcripts of session ${id}: ${hits.join(', ')}`);
    if (hits.length) return hits[0];
  }
  return null;
}

// When any transcript of the session was last written, its subagents included.
function lastWritten(file) {
  const dir = subagentsOf(file);
  const agents = namesIn(dir).filter((n) => /^agent-.+\.jsonl$/.test(n));
  return Math.max(writtenAt(file), ...agents.map((n) => writtenAt(path.join(dir, n))));
}

// The earliest user or assistant line of a transcript, the lines session.mjs counts as activity; Infinity without one.
async function firstEvent(file) {
  let first = Infinity;
  let top = true;
  for await (let line of readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
    if (top) { line = line.replace(/^\uFEFF/, ''); top = false; }
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ms = o?.type === 'user' || o?.type === 'assistant' ? Date.parse(o.timestamp) : NaN;
    if (ms < first) first = ms;
  }
  return first;
}

const bucket = () => ({ agents: 0, tokens: 0, cost: 0, unpriced: new Set() });
function add(into, agent) {
  into.agents++;
  into.tokens += sumOf(Object.values(agent.tokens), (n) => n);
  if (agent.cost === null) for (const m of agent.unpriced) into.unpriced.add(m);
  else into.cost += agent.cost;
}

// What the recorded sessions hold of the task. Transcripts are large: one session is read at a time, only sums are kept,
// and one last written before the task began is not opened.
async function readSessions(ids, { task, homes, configPath, overrides, since, roles }) {
  const got = { found: 0, missing: 0, skipped: 0, all: bucket(), validators: bucket(), activeMs: null, rounds: new Set(), firstMs: Infinity, untagged: [] };
  // A file system that ignores case finds one transcript under two spellings of its id.
  const seen = new Set();
  for (const id of ids) {
    const file = findTranscript(id, homes);
    if (!file) { got.missing++; continue; }
    const real = fs.realpathSync.native(file);
    if (seen.has(real)) continue;
    seen.add(real);
    got.found++;
    if (since !== null && lastWritten(file) < since) continue;
    const session = await readSession(file, { configPath, overrides, strictMeta: true });
    got.skipped += session.skipped_lines;
    for (const agent of session.agents) {
      if (agent.task === task) {
        // A text or a negative count in a transcript would join the sum as a wrong number.
        if (!Object.values(agent.tokens).every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error(`session ${id}, agent ${agent.id}: a token count is not a whole number of 0 or more`);
        add(got.all, agent);
        if (roles.has(agent.role)) add(got.validators, agent);
        got.rounds.add(agent.round);
        // Without a task row the first tagged agent is where the task began.
        if (since === null) got.firstMs = Math.min(got.firstMs, await firstEvent(agentFile(file, agent.id)));
      } else if (agent.id !== 'main' && agent.task === 'untagged') {
        got.untagged.push({ id: agent.id, role: agent.role, description: agent.description, at: writtenAt(agentFile(file, agent.id)) });
      }
    }
    // Main-thread time of no task is filed with no round, under a word a task may have as its id.
    for (const d of session.durations) if (d.task === task && d.round !== null && d.activeMs !== null) got.activeMs = (got.activeMs ?? 0) + d.activeMs;
  }
  return got;
}

const slashed = (p) => p.split(path.sep).join('/');
const noCommand = (what, name) => `no command is printed, first fix the ${what} name in ${shellWord(name)}, which holds a character a shell reads`;
// `record <item> <rest>` as a line to paste. A path a shell would act on gets the name to fix in place of the command, as
// in the close check.
function recordLine(itemDir, rest) {
  const [item, script] = [path.resolve(itemDir), tool].map(slashed);
  const unsafe = [item, script].find((p) => shellWord(p) !== p);
  return unsafe ? noCommand('folder', unsafe) : `node '${script}' record '${item}' ${rest}`;
}

// The files of the item's audits folder that Codex wrote for the task: <id>-codex.* and <id>-codex-*, the id whole, and
// the same of a child id <id>-<child> that speaks for the task.
function codexReports(itemDir, task, speaks) {
  const dir = path.join(itemDir, 'audits');
  const named = (n) => {
    if (!n.startsWith(`${task}-`)) return false;
    const rest = n.slice(task.length + 1);
    if (/^codex[.-]/.test(rest)) return true;
    const child = /^(.+?)-codex[.-]/.exec(rest)?.[1];
    return child !== undefined && speaks(`${task}-${child}`);
  };
  return namesIn(dir).filter((n) => named(n) && !statOf(path.join(dir, n))?.isDirectory()).sort();
}

// What to run when Codex audited and the ledger has no row of it: one command for each log it left, else one to fill in.
function recordCodex(itemDir, task, files, audited) {
  const command = (log) => recordLine(itemDir, `codex task='${task}' 'round=<n>' ${log}`);
  const logCommand = (name) => (shellWord(name) === name
    ? command(`log='${slashed(path.resolve(itemDir, 'audits', name))}'`)
    : noCommand('file', `audits/${name}`));
  const logs = files.filter((n) => n.endsWith('.log'));
  const names = files.slice(0, LISTED).map((n) => shellWord(`audits/${n}`)).join(', ');
  const rest = files.length > LISTED ? ` and ${files.length - LISTED} more` : '';
  const found = files.length ? `in the item folder: ${names}${rest}` : 'an audit row or a finding shows that Codex audited';
  return [
    `no codex row for ${task}; ${found}`,
    ...(logs.length ? logs.slice(0, LISTED).map(logCommand) : [command("'log=<file>'")]),
    // Once one codex row is there the files are not asked for again, so the logs left out must be said.
    ...(logs.length > LISTED ? [`and ${logs.length - LISTED} more log files: record each the same way`] : []),
    // A file can carry that name without Codex having written it; an audit row or a finding cannot.
    ...(audited ? [] : ['for a report another model wrote, give --reason codexTokens=<text>']),
  ];
}

// Why nothing was written for lack of a tag: the subagents that may be the missing ones, newest first, each with the
// command that tags it. A path a shell would act on gets the name to fix in place of the command, as in the close check.
function tagFirst(what, { itemDir, task, untagged, start }) {
  const command = (id) => recordLine(itemDir, `tag agent='${id}' task='${task}' 'round=<n>'`);
  const commandFor = (id) => {
    try { normalize('tag', { agent: id, task, round: 1 }); } catch { return 'no command, the ledger does not accept this id'; }
    return command(id);
  };
  const since = start === null ? '' : ' since the task began';
  const list = untagged.filter((a) => start === null || a.at >= start).sort((a, b) => b.at - a.at);
  if (!list.length) return [what, `no untagged subagent${since}; tag the agent or session that did the work:`, command('<id>')];
  return [
    what,
    `untagged subagents${since}:`,
    ...list.slice(0, LISTED).map((a) => `- ${shellWord(String(a.description).replace(/\s+/g, ' ').trim() || '(no description)')} (${shellWord(a.role)}): ${commandFor(a.id)}`),
    ...(list.length > LISTED ? [`and ${list.length - LISTED} more`] : []),
  ];
}

// Writes the measure row of a done task. Throws with code REFUSED, writing nothing, when the board has no done row for it,
// the ledger has no close row, no agent or validator is tagged, a value is null with no reason, or the ledger got a row
// the numbers come from, a tag row or a session row while it was measured.
// Returns the fields of reasons that were not needed.
export async function measureTask(itemDir, task, { homes = defaultHomes(), configPath, reasons = {} } = {}) {
  // session.mjs files every agent without a tag under this word: measured as a task, it would take them all.
  if (task === 'untagged') throw refuse('untagged is the word for no tag, not a task id');
  // A home that is not there holds no transcript, which would read as transcripts gone.
  const noProjects = homes.find((home) => !hasProjects(home));
  if (noProjects !== undefined) throw new Error(`no projects folder in the Claude home ${noProjects}`);
  const board = fs.readFileSync(path.join(itemDir, 'STATUS.md'), 'utf8');
  if (!findColumns(board)) throw new Error('STATUS.md has no table with Task and State columns');
  // Counted as the close hook counts them, which compares this number with the board later.
  const done = doneCounts(board);
  if (!Object.hasOwn(done, task)) throw refuse(`no done row for ${task} on the board`);
  const { rows, errors } = readLedger(itemDir, { strict: true });
  if (errors.length) console.error(`measure: ${errors.length} damaged ledger line(s), not counted`);
  const config = loadConfig(configPath);
  const mine = rows.filter((r) => r.task === task);
  // The end of a finished task is its close row, never the moment somebody measures it.
  const close = mine.find((r) => r.kind === 'close');
  if (!close) {
    throw refuse([
      `no close row for ${task}, so nothing says when its work ended: run the first command if it ended now, the second if it ended earlier`,
      recordLine(itemDir, `close task='${task}'`),
      recordLine(itemDir, `close task='${task}' backfilled=yes`),
    ].join('\n'));
  }
  // A later tag row for the same agent wins, as in the report.
  const overrides = Object.fromEntries(rows.filter((r) => r.kind === 'tag').map((r) => [r.agent, { task: r.task, round: r.round }]));
  const recorded = [...new Set(rows.filter((r) => r.kind === 'session').map((r) => r.id))];
  // A row written at the end of a task, a backfilled one included, never says when it started.
  const taskRow = mine.find((r) => r.kind === 'task' && !r.backfilled);
  const since = taskRow ? Date.parse(taskRow.time) : null;
  const roles = new Set(Object.values(config.auditor_roles ?? {}).filter(Boolean));
  const got = await readSessions(recorded, { task, homes, configPath, overrides, since, roles });
  if (got.skipped) console.error(`measure: ${got.skipped} unreadable transcript line(s), not counted`);
  const start = since ?? (Number.isFinite(got.firstMs) ? got.firstMs : null);

  const audits = mine.filter((r) => r.kind === 'audit');
  // What Codex did under a child id <id>-<child> speaks for the task too, unless a row of the board owns that child: its own
  // row, or the row of an id it is under, so that A-b-c goes to a row A-b.
  const rowed = [...boardIds(board)].filter((b) => b.startsWith(`${task}-`));
  const speaks = (id) => id === task || Boolean(id?.startsWith(`${task}-`) && !rowed.some((b) => id === b || id.startsWith(`${b}-`)));
  const codexRows = rows.filter((r) => r.kind === 'codex' && speaks(r.task));
  // An audit row by Codex, or a finding it raised, shows that it audited.
  const codexAudited = rows.some((r) => speaks(r.task) && ((r.kind === 'audit' && r.auditor === 'codex')
    || (r.kind === 'finding' && r.sources.split(',').some((s) => s.startsWith('codex:')))));
  // A report or a log in the item shows it too: the ledger may only lack its row.
  const codexFiles = codexRows.length ? [] : codexReports(itemDir, task, speaks);
  // A refusal for a missing tag asks for that row as well, so that one run tells everything there is to record.
  const unrecorded = () => (codexFiles.length ? recordCodex(itemDir, task, codexFiles, codexAudited) : []);

  // With every transcript gone there is nothing left to tag.
  const gone = recorded.length && got.missing === recorded.length ? `transcripts gone: ${got.missing} of ${recorded.length}` : undefined;
  if (!gone) {
    const list = { itemDir, task, untagged: got.untagged, start };
    const tagged = got.all.agents || Object.entries(overrides).some(([agent, o]) => agent !== 'main' && o.task === task);
    if (!tagged) throw refuse([...tagFirst(`no tagged agent or session for ${task}`, list), ...unrecorded()].join('\n'));
    // A validator run as its own session has no tag to give: both of its values then need their reason.
    if (!got.validators.agents && !(reasons.validatorTokens && reasons.validatorCostUsd)) {
      throw refuse([...tagFirst(`no tagged validator for ${task}`, list), 'or give --reason validatorTokens=<text> and --reason validatorCostUsd=<text> for a validator run as its own session', ...unrecorded()].join('\n'));
    }
  }

  const verified = audits.filter((r) => r.auditor === 'verifier');
  const rounds = new Set([...got.rounds, ...audits.map((r) => r.round)]);
  // Work after the close, a correction for one, moves the end. A backfilled row was written later than what it tells of.
  let wallMs = null;
  if (!close.backfilled && start !== null) {
    const end = Math.max(Date.parse(close.time), ...mine.filter((r) => REWORK.includes(r.kind) && !r.backfilled).map((r) => Date.parse(r.time)));
    wallMs = actualWallMs([{ kind: 'task', task, time: new Date(start).toISOString() }], { task, time: new Date(end).toISOString() });
  }
  const tokensIn = (b) => (b.agents ? b.tokens : null);
  const costIn = (b) => (b.agents && !b.unpriced.size ? b.cost : null);
  const values = {
    wallMs,
    activeMs: got.activeMs,
    tokens: tokensIn(got.all),
    costUsd: costIn(got.all),
    validatorTokens: tokensIn(got.validators),
    validatorCostUsd: costIn(got.validators),
    codexTokens: codexRows.length ? sumOf(codexRows, (r) => r.tokens) : null,
    rounds: rounds.size || null,
    reported: audits.length ? sumOf(verified.length ? verified : audits, (r) => r.reported) : null,
    confirmed: audits.length ? taskScores(rows, config.score).find((s) => s.task === task).confirmed : null,
    sessions: got.found,
    missingSessions: got.missing,
    doneRows: done[task],
  };

  // The causes this tool can prove.
  const noPrice = (b) => (b.unpriced.size ? `no price for ${[...b.unpriced].join(', ')}` : gone);
  const noStart = () => {
    if (close.backfilled) return 'close row is backfilled';
    if (start === null) return gone ?? 'no start recorded';
    return undefined;
  };
  const proven = {
    wallMs: noStart(),
    activeMs: gone,
    tokens: gone,
    costUsd: noPrice(got.all),
    validatorTokens: gone,
    validatorCostUsd: noPrice(got.validators),
    codexTokens: codexRows.length || codexAudited || codexFiles.length ? undefined : 'Codex did not audit',
    rounds: gone,
  };
  const why = {};
  const bare = [];
  for (const field of MEASURE_FIELDS.filter((f) => values[f] === null)) {
    const text = proven[field] ?? reasons[field];
    if (text === undefined) bare.push(field);
    else why[field] = text;
  }
  if (bare.length) {
    const lines = [`no reason for null ${bare.join(', ')}: give --reason <field>=<text> for each`];
    if (bare.includes('codexTokens') && (codexAudited || codexFiles.length)) {
      lines.push(...recordCodex(itemDir, task, codexFiles, codexAudited));
    }
    throw refuse(lines.join('\n'));
  }

  recordMeasure(itemDir, { task, ...values, reasons: why }, rows, speaks);
  return { ignored: Object.keys(reasons).filter((f) => values[f] !== null) };
}

// Exit 0 written, 1 read error, 2 bad usage or refused. Only 0 writes a row.
export async function main(argv) {
  const usage = (why) => { console.error(why ? `measure: ${why}` : USAGE); return 2; };
  const homes = [];
  const reasons = {};
  let dir;
  let task;
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (!option.startsWith('--')) {
      if (dir !== undefined) return usage();
      dir = option;
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) return usage();
    if (option === '--task' && task === undefined) task = value;
    else if (option === '--claude-home') homes.push(value);
    else if (option === '--reason') {
      const cut = value.indexOf('=');
      const field = value.slice(0, cut);
      const text = value.slice(cut + 1).trim();
      if (cut < 1 || !MEASURE_FIELDS.includes(field)) return usage(`--reason takes <field>=<text>, with a field of: ${MEASURE_FIELDS.join(', ')}`);
      if (!text) return usage(`--reason ${field} has no text`);
      if (Object.hasOwn(reasons, field)) return usage(`--reason ${field} is given twice`);
      reasons[field] = text;
    } else return usage();
  }
  if (!dir || !task) return usage();
  try { normalize('close', { task }); } catch (e) { return usage(e.message); }
  try {
    const { ignored } = await measureTask(dir, task, { reasons, ...(homes.length && { homes }) });
    for (const field of ignored) console.error(`measure: --reason ${field} not stored: the field has a measured value`);
    console.log(`recorded measure ${task}`);
    return 0;
  } catch (e) {
    if (e.code === 'REFUSED') { console.error(`measure: ${e.message}`); return 2; }
    console.error(`measure: ${errorText(e)}`);
    return 1;
  }
}
