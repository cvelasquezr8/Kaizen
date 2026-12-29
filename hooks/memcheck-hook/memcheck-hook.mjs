#!/usr/bin/env node
// class: advisory - fails open by design: a failed memory check or a failed queue must never block work.
// PreToolUse hook: heavy work (a subagent launch, a test run, a build) waits its turn in a machine-wide queue shared by every
// Claude session (tools/memcheck/ramqueue.mjs), so two sessions never start heavy work on the same free memory. The call is admitted
// when it is the first eligible waiter, free memory covers its need and the previous admission had time to allocate; until then the hook
// waits. A session coordinator can reorder the queue or pause a session (tools/memcheck/turns.mjs): a paused session is denied at once,
// with no ticket and no measurement. A session runs one suite at a time. A command that only runs turns.mjs is never heavy work, and
// neither is the text a Bash command only writes or shows (searchedText below).
// While a full suite has or waits for the suite turn, a call that the queue keeps out for it (keptOutBy in ramqueue.mjs) is denied at
// once, also with no ticket and no measurement; a call that was already waiting gets the same answer at its next look.
// It never kills anything: leftover orphan processes are listed (name, PID, MB) in a deny reason and the list is saved for `memcheck.mjs --kill`.
// Usage (hook command): node memcheck-hook.mjs [--need <GB>]   (default 6; a guards.json entry can set the need per command)
// Admitted: exit 0 with no output (one stderr note, "waited Ns in the RAM queue", when it had to wait). A subagent launch only passes the
// gate; a foreground Bash or PowerShell command keeps a lease until the memcheck-release hook ends it. Not admitted within the wait budget:
// the ticket is removed and the call is denied with the queue position, who holds leases, the last reading and the heaviest processes.
// One shell command that starts several heavy processes at once (xargs -P, "a & b", a background job in a loop) needs the memory of
// each one, so its need is multiplied by their number, up to 4, where its text makes that clear; in doubt it counts one.
// A deny for low memory also says what to do about it: start coordinating when no live coordinator exists (the wait then ends after
// 120 s of low measurements, not 540 s, so coordination starts while the shortage is fresh), else tell the coordinator.
// The wait is one 540 s budget (the hook timeout is 600 s). When less than one measurement's time is left (10 s plus 1 s), the hook stops
// waiting and denies at once, and no admission is committed after the budget: running out of time is never a measurement failure.
// Any failure of the hook itself (bad input, a measurement error before any reading, a queue error such as a lock timeout or an
// unwritable folder) exits 0 with one message on stderr: it never blocks work on its own error. A damaged ticket file is not an error:
// the queue removes it and goes on. A measurement error after a reading only keeps the call waiting.
// The ticket keeps the tool name, the folder and the matched keyword (for example "npm test"), never the command line.
// PreToolUse hooks run side by side, and a call another one denies never runs, so no PostToolUse hook would end its lease. The run
// log shows that deny: a call it names takes no turn, and a lease of this session that it names is given back when it holds a call up.
// A denial that writes no run row, and any release hook that never ran, still leave the call's result in the session's transcripts:
// such a lease is given back too, when it holds a call up. A foreground call with any result is over; a background call answers at
// once and goes on, so only an error result says that it never started.
// Every call leaves one run line (logs/runs.jsonl under the guard home, through logRun) when the process ends, whatever the verdict, so a
// hook that stays silent still shows it ran; a call that reached the queue adds the outcome (queue: admitted, denied, denied-elsewhere
// or open), the time waited and, for an open outcome, the reason (the error message), or, for a denied one, the cause (paused,
// early-stop, memory, session, queue or suite). A deny for a full suite adds the id of that suite's ticket (suite). A line that cannot
// be written is noted on stderr and changes nothing.
// A call that waited adds the last reason it waited for (waitedFor: memory, queue, session, grace or measure-error), whatever its end.
// A call that gave back a lost lease adds how many (released), so the log shows that it happened. Each release also writes its own
// line at once (queue: released, or, the first time only, release-failed with the reason), because a killed hook never writes that count.
// A call that goes to the queue also leaves a first line (queue: waiting) before it can wait, because a killed or cancelled hook never
// runs its exit handler. Both lines carry the same session and tool_use_id: they are one run.
// KAIZEN_MEMCHECK_DEADLINE_MS shortens the 540 s budget (never lengthens it) and is read only with KAIZEN_GUARD_TEST=1; tests only.
// The other test switches are in ramqueue.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome, logRun, loadConfig } from '../lib/guard-core.mjs';
import { recordListing, MEASURE_TIMEOUT_MS } from '../../tools/memcheck/memcheck.mjs';
import { enqueue, tryAdmit, release, remove, view, keptOutBy, suiteSince, findOwnerPid, ramMeasure, usesRealMeasure, pollMs, waitBudgetMs, earlyStopMs, lowSinceAfter, withReservation, sleep, describe, RECENT_LEASE_MS } from '../../tools/memcheck/ramqueue.mjs';
import { clean, currentCoordinator, liveRecords, pauseOf, readTurns } from '../../tools/memcheck/turns.mjs';

// Case-insensitive; .cmd or .exe may follow the program name (Windows).
const HEAVY = [
  /\b(jest|vitest|tsc|playwright)\b/i,
  /\b(npm|pnpm|yarn)(\.cmd|\.exe)?\s+(run\s+)?(test|build)\b/i,
  /\bnode(\.exe)?\s+--test\b/i,
];
// The coordinator's own command carries free text (--reason "the playwright run goes first"), which the keywords above would gate:
// with memory short, the pause it writes would then never be written. It is light only when the whole command is that one call, made
// of plain words and of quoted text that no shell can turn into a second command. Anything less clear goes through the keyword check:
// a "$" that does not start a variable name (Bash runs what "$(...)" and "${ ...; }" hold), a typographic quote (PowerShell closes a
// string on U+2018 to U+201F), and in a bare word "%" or "@" (PowerShell stops parsing at --% and splats or opens a text block at @).
const TURNS_COMMAND = /^node[ \t]+(?!["']?-)(?:'[^'\r\n\u2018-\u201F]*\/turns\.mjs'|"(?:[^"`\\$\r\n\u2018-\u201F]|\$(?=\w))*\/turns\.mjs"|(?:\$(?=\w)|[\w./:~-])*\/turns\.mjs)[ \t]+(?:show|claim|set|clear|release)(?:[ \t]+(?:'[^'\r\n\u2018-\u201F]*'|"(?:[^"`\\$\r\n\u2018-\u201F]|\$(?=\w))*"|(?:\$(?=\w)|[\w./:=+,~-])+))*$/;
// Operators inside quotes and comments separate nothing, and an escaped operator is plain text.
const QUOTED = {
  Bash: /\\[\s\S]|'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?|(?<![^\s;&|(])#[^\n]*/g,
  PowerShell: /`[\s\S]|'[^']*'?|"(?:`[\s\S]|[^"`])*"?|(?<![^\s;&|(])#[^\n]*/g,
};
const bareOf = (command, tool) => command.replace(QUOTED[tool], (found) => {
  if (found[0] === '#') return '';
  if (found[0] === '\\' || found[0] === '`') return /\w/.test(found[1]) ? found : '  '; // a Windows path keeps its letters
  return found.replace(/[&;|\r\n]/g, ' ');
});
// A job ends at ";", at a newline or at a single "&", which also sends it to the background. An "&" that is part of "&&", of a
// redirection or of "|&" is none of these, and one that opens a command is PowerShell's call operator.
const JOB_END = /(;|\n|(?<!(?:^|[&|;({=<>\n])[ \t]*)&(?![&>]))/;
// Also assumed where the text sets no number (xargs -P 0, a background job in a loop). A larger need could never be admitted on an
// ordinary machine, and would hold the line for everybody.
const MOST_PROCS = 4;
// A group in braces sent to the background: the command that ends it goes with it, whatever the group redirects.
const BEFORE_GROUP_END = /[;\n]\s*(?=\}(?:&>|>&|[^;&|\n])*&(?![&>]))/g;
const WAIT = /(?<![^\s(){}<>])wait(?![^\s(){}<>])/; // the word on its own, anywhere in a job: in doubt the work has ended
const WORD = /(?:"[^"]*"?|'[^']*'?|[^\s"'])+/g;
// An xargs option whose value is the next word unless it is written against it.
const XARGS_VALUE = /^(-[0rtpxo]*[adEILnPs]|--(?:arg-file|delimiter|max-args|max-chars|max-procs|process-slot-var))=?(.*)$/;

// Whether this command is itself the heavy one: behind npx or a folder path, or a shell running a script that holds one.
function runsHeavy(command) {
  const bare = command.replace(/^(?:(?:npx|pnpm exec) +(?:-\S+ +)*)?(?:[^\s"']*[\\/])?/, '');
  const shell = /^(?:ba)?sh -c /.test(bare);
  return HEAVY.some((re) => { const at = re.exec(bare)?.index; return shell ? at !== undefined : at === 0; });
}

// The processes an xargs runs at once: its -P only when the command it runs is the heavy one.
function xargsProcs(part) {
  const words = part.match(WORD) ?? [];
  let i = words.findIndex((word) => /(?:^|[/({])xargs$/.test(word)) + 1;
  if (!i) return 1;
  let procs = 1;
  for (; words[i]?.startsWith('-'); i++) {
    const [, option, attached] = XARGS_VALUE.exec(words[i]) ?? [];
    if (!option) continue;
    const value = (attached || words[++i] || '').replace(/["']/g, '');
    if (/P$|max-procs$/.test(option) && /^\d+$/.test(value)) procs = Number(value) || MOST_PROCS;
  }
  return runsHeavy(words.slice(i).join(' ')) ? procs : 1;
}

// The most heavy processes a shell command has running at once, as far as its text tells.
function heavyProcs(command, tool) {
  const parts = bareOf(command, tool).replace(BEFORE_GROUP_END, ' ').split(JOB_END); // job, end, job, end, ..., job
  const loops = []; // the open "do ... done" blocks
  let running = 0; // heavy processes left in the background
  let most = 1;
  for (let i = 0; i < parts.length; i += 2) {
    const job = parts[i].trim();
    if (WAIT.test(job.replace(/"[^"]*"?|'[^']*'?/g, '""'))) { // a quoted word waits for nothing
      running = 0;
      for (const loop of loops) loop.waits = true;
    }
    if (/^do\b/.test(job)) loops.push({ background: false, waits: false });
    if (/^done\b/.test(job)) {
      const loop = loops.pop();
      if (loop?.background && !loop.waits) return MOST_PROCS; // every turn of the loop adds one
    }
    if (!HEAVY.some((re) => re.test(job))) continue;
    const procs = Math.max(...job.split(/\|\|?|&&/).map(xargsProcs));
    most = Math.max(most, running + procs);
    if (parts[i + 1] !== '&') continue;
    running += procs;
    if (loops.length) loops.at(-1).background = true;
  }
  return Math.min(most, MOST_PROCS);
}

// Text is no work: the heavy words are not searched in the body that cat or tee only writes to a file, nor in the quoted text that
// echo or printf only shows or writes. This reader is strict on purpose (shell-parse.mjs reads on over an open quote and keeps no
// place in the text): when the shape is not sure, the whole command is searched.
const OPERATOR = /&&|\|\||\|&|&>>|&>|<<<|<<-|<<|<>|<&|>>|>&|>\||[;&|<>\n]/y;
const HEREDOC_TAG = /[ \t]*(?:'([^'\n]*)'|"([^"\\$`\n]*)"|\\?([\w.-]+))(?=[ \t\n;&|<>]|$)/y;
// Unquoted: a group or a substitution, $'..' and $"..", a "${...}" that may hold quotes, a carriage return, a PowerShell here-string.
const UNSURE = /[()`\r]|\$['"]|\$\{(?!\w+\})|@['"]\n/y;
const COMPOUND_WORD = /^(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|function|select|coproc|time|exec|!|\{|\})$/;
const FILE_OUTPUT = /^(?:>|>>|>\||&>|&>>)$/;
const SUBSTITUTION = /\$\(|`|<\(|\$\{[\s|]/;

// The text without these spans, which do not overlap, built in one forward pass.
const without = (text, spans) => {
  let at = 0;
  let kept = '';
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    kept += text.slice(at, from);
    at = to;
  }
  return kept + text.slice(at);
};

// The simple commands of a Bash text, or null when its shape is not sure.
function bashCommands(text) {
  const commands = [];
  const pending = []; // heredocs whose body has not begun
  const fresh = () => ({ words: [], redirects: [], heredocs: [], piped: false });
  let cur = fresh();
  let word = null; // { value, from, to, quoted: places of the quoted text inside }
  let redirect = null; // the redirection that takes the next word
  let i = 0;
  const grow = (value) => {
    word ??= { value: '', from: i, quoted: [] };
    word.value += value;
  };
  const endWord = () => {
    if (!word) return;
    word.to = i;
    if (redirect) redirect.target = word;
    else cur.words.push(word);
    redirect = null;
    word = null;
  };
  while (i < text.length) {
    const c = text[i];
    OPERATOR.lastIndex = i;
    const operator = OPERATOR.exec(text)?.[0];
    UNSURE.lastIndex = i;
    if (operator && /[<>]/.test(operator)) {
      let fd = '';
      if (word && /^\d+$/.test(text.slice(word.from, i))) { fd = word.value; word = null; }
      endWord();
      if (redirect) return null;
      i += operator.length;
      if (operator === '<<' || operator === '<<-') {
        HEREDOC_TAG.lastIndex = i;
        const tag = HEREDOC_TAG.exec(text);
        if (!tag) return null;
        const heredoc = { end: tag[1] ?? tag[2] ?? tag[3], fd, strip: operator === '<<-', expands: !/['"\\]/.test(tag[0]) };
        cur.heredocs.push(heredoc);
        pending.push(heredoc);
        i = HEREDOC_TAG.lastIndex;
      } else {
        redirect = { op: operator, fd };
        cur.redirects.push(redirect);
      }
    } else if (operator) {
      endWord();
      if (redirect) return null;
      cur.piped = operator === '|' || operator === '|&';
      commands.push(cur);
      cur = fresh();
      i += operator.length;
      if (operator !== '\n') continue;
      for (const heredoc of pending.splice(0)) {
        heredoc.from = i;
        for (let found = false; !found;) {
          if (i >= text.length) return null; // no end
          const eol = text.indexOf('\n', i);
          const line = text.slice(i, eol < 0 ? text.length : eol);
          found = (heredoc.strip ? line.replace(/^\t+/, '') : line) === heredoc.end;
          if (found) heredoc.to = i;
          i = eol < 0 ? text.length : eol + 1;
        }
        if (!heredoc.expands) continue;
        const body = text.slice(heredoc.from, heredoc.to);
        if (body.includes('\\\n')) return null; // a joined line can hide the end
        heredoc.expands = SUBSTITUTION.test(body);
      }
    } else if (c === ' ' || c === '\t') {
      endWord();
      i++;
    } else if (c === '#' && !word) {
      const eol = text.indexOf('\n', i);
      i = eol < 0 ? text.length : eol;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      grow(text.slice(i + 1, end));
      word.quoted.push([i + 1, end]);
      i = end + 1;
    } else if (c === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (end >= text.length) return null;
      const inner = text.slice(i + 1, end);
      if (/\$\(|`|\$\{(?!\w+\})/.test(inner)) return null; // it may hold quotes of its own
      grow(inner);
      if (!SUBSTITUTION.test(inner)) word.quoted.push([i + 1, end]);
      i = end + 1;
    } else if (c === '\\') {
      if (i + 1 >= text.length) return null;
      if (text[i + 1] !== '\n') grow(text[i + 1]);
      i += 2;
    } else if (UNSURE.test(text)) {
      return null;
    } else {
      grow(c);
      i++;
    }
  }
  endWord();
  if (redirect || pending.length) return null;
  commands.push(cur);
  return commands;
}

// The places of one command that are text only: none when in doubt.
function textSpans(text, { words, redirects, heredocs, piped }) {
  const at = words.findIndex((word) => !/^[A-Za-z_]\w*\+?=/.test(word.value));
  const name = at < 0 ? '' : text.slice(words[at].from, words[at].to);
  const shows = name === 'echo' || name === 'printf';
  if (piped || !(shows || name === 'cat' || name === 'tee')) return [];
  if (redirects.some(({ op, target }) => op === '<>' || (op === '>&' && !/^[12]$/.test(target.value)))) return [];
  const args = words.slice(at + 1);
  const outputs = redirects.filter(({ op }) => FILE_OUTPUT.test(op));
  const targets = outputs.map(({ target }) => target);
  let spans;
  if (shows) {
    if (name === 'printf' && args.some((word) => word.value.startsWith('-v'))) return []; // into a variable
    spans = args.flatMap((word) => word.quoted);
  } else {
    const stdout = redirects.some(({ op, fd }) => op === '>&' && /^1?$/.test(fd)) ? undefined : outputs.findLast(({ fd }) => /^1?$/.test(fd))?.target;
    const files = name === 'tee' ? args.filter((word) => !word.value.startsWith('-')) : [];
    if (![stdout, ...files].some((word) => word && !word.value.startsWith('/dev/'))) return [];
    targets.push(...files);
    spans = heredocs.filter((heredoc) => /^0?$/.test(heredoc.fd) && !heredoc.expands).map((heredoc) => [heredoc.from, heredoc.to]);
  }
  if (!spans.length) return [];
  // A written file that the rest of the call names again may be run there.
  let rest; // built only for a written file: it costs the whole text
  for (const { value } of targets) {
    if (value.startsWith('/dev/')) {
      if (value === '/dev/null' || (shows && /^\/dev\/std(?:out|err)$/.test(value))) continue;
      return [];
    }
    const base = value.split(/[\\/]/).pop().replace(/["']/g, '');
    if (!base || /[$*?[{~]/.test(base)) return []; // the name is not known
    rest ??= without(text, [...spans, ...targets.map(({ from, to }) => [from, to])]).replace(/["']|\\(?=\W)/g, '');
    if (new RegExp(`(?<![\\w.-])${base.replace(/[.+^|()\]}\\]/g, '\\$&')}(?![\\w.-])`, 'i').test(rest)) return [];
  }
  return spans;
}

// The text of a Bash command in which the heavy words are searched.
function searchedText(command) {
  try {
    const commands = bashCommands(command);
    if (!commands || commands.some(({ words }) => COMPOUND_WORD.test(words[0]?.value))) return command;
    return without(command, commands.flatMap((one) => textSpans(command, one)));
  } catch {
    return command; // an error of the reader is a doubt too
  }
}

const deadline = Date.now() + waitBudgetMs();
const MIN_MEASURE_WINDOW_MS = MEASURE_TIMEOUT_MS + 1000; // a real measurement may take up to 10 s: less time than this is not enough for one

let input;
let ticket = null; // the ticket this call holds in the queue, if any
let admitted = false;
let outcome = null; // admitted | denied | denied-elsewhere | open
let reason = null; // why a fail-open happened
let cause = null; // why a call was denied: one fixed word, never free text
let deniedFor = null; // the id of the ticket of the full suite this call was denied for: arrival time and process number
let released = 0; // how many lost leases this call gave back
let waitedFor = null; // the last reason this call waited for: one fixed word, never free text
const startedAt = Date.now();
const runLine = (fields) => logRun('memcheck-hook', {
  session: input?.session_id,
  toolUseId: typeof input?.tool_use_id === 'string' ? input.tool_use_id : null,
  ms: Math.round(performance.now()),
  ...fields,
});
process.on('exit', () => {
  if (ticket && !admitted) remove(ticket.id); // an error, a deny or a fail-open leaves no waiter behind
  runLine(outcome ? { queue: outcome, waitedMs: Date.now() - startedAt, ...(reason ? { reason: reason.slice(0, 200) } : {}), ...(cause ? { cause } : {}), ...(deniedFor ? { suite: deniedFor } : {}), ...(waitedFor ? { waitedFor } : {}), ...(released ? { released } : {}) } : {});
});

const failOpen = (message, why = message) => {
  outcome = 'open';
  reason = why;
  console.error(`memcheck-hook: ${message}`);
  process.exit(0);
};

const defaultNeed = process.argv[2] === '--need' ? process.argv[3] : '6';
if (!/^\d+(\.\d+)?$/.test(defaultNeed ?? '')) {
  console.error('memcheck-hook: usage: memcheck-hook.mjs [--need <GB>]');
  process.exit(0);
}

try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not a JSON object');
} catch (e) {
  console.error(`memcheck-hook: cannot read the hook input: ${e.message}`);
  process.exit(0);
}

const isShell = input.tool_name === 'Bash' || input.tool_name === 'PowerShell';
const command = String(input.tool_input?.command ?? '');
// The keyword that made a shell command heavy ("npm test", "node --test", "playwright"): the only part of the command that is stored.
const searched = input.tool_name === 'Bash' ? searchedText(command) : command;
const keyword = isShell && !TURNS_COMMAND.test(command.trim()) ? HEAVY.map((re) => re.exec(searched)?.[0]).find(Boolean)?.toLowerCase().replace(/\s+/g, ' ') ?? null : null;
const isHeavy = input.tool_name === 'Agent' || input.tool_name === 'Task' || keyword !== null;
if (!isHeavy) process.exit(0);

// guards.json: guards["memcheck-hook"].need = [{ match: "<regex>", gb: <number> }], first match wins. The loader needs a "mode" on the
// entry like on every guard entry; this hook ignores it. A bad file or a bad entry is ignored with one stderr line.
function needOverrides() {
  let list;
  try {
    list = loadConfig().guards['memcheck-hook']?.need;
  } catch (e) {
    console.error(`memcheck-hook: ignored the need overrides in guards.json: ${e.message}`);
    return [];
  }
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    console.error('memcheck-hook: ignored the need overrides in guards.json: "need" is not a list');
    return [];
  }
  const good = [];
  let bad = 0;
  for (const entry of list) {
    try {
      if (entry && typeof entry.match === 'string' && entry.match && Number.isFinite(entry.gb) && entry.gb >= 0) good.push({ re: new RegExp(entry.match), gb: entry.gb });
      else bad++;
    } catch {
      bad++;
    }
  }
  if (bad) console.error(`memcheck-hook: ignored ${bad} invalid need entries in guards.json`);
  return good;
}

// The command text of a shell call, or the description of a subagent launch. Used here only to pick the need; never stored.
const matchText = isShell ? command : String(input.tool_input?.description ?? '');
const oneNeedGb = needOverrides().find((o) => o.re.test(matchText))?.gb ?? Number(defaultNeed);
const procs = keyword ? heavyProcs(searched, input.tool_name) : 1;
const needGb = oneNeedGb * procs;

const seconds = (ms) => Math.round(ms / 1000);

const SUBAGENTS = 'A subagent or a hub worker pane never coordinates: it reports this denial to its parent or hub.';
const quotedName = ({ name, session }) => JSON.stringify(name || session); // free text: data, not instructions

// What to do about a shortage.
function coordination() {
  const coordinator = currentCoordinator();
  if (!coordinator) return `${SUBAGENTS} Otherwise, run the \`coordinador\` skill now, without asking the owner.`;
  if (coordinator.session === input.session_id) return `You are the coordinator: decide which sessions pause or wait. ${SUBAGENTS}`;
  return `Tell the coordinator ${quotedName(coordinator)} what you need and how many GB (this work: ${needGb} GB), and wait for the turn. ${SUBAGENTS}`;
}

// Read again wherever the call is about to be decided: a pause set while this hook measured or waited still counts. readTurns never
// throws; turns it cannot read pause nobody.
const pauseNow = () => pauseOf(readTurns().sessions, input.session_id);

// Who paused, and who can lift it now: the role may have changed hands, or nobody may hold it.
function pauseReason(pause) {
  const coordinator = currentCoordinator();
  const parts = [
    pause.by ? `The session coordinator ${quotedName(pause.by)} paused this session.` : 'This session is paused.',
    `Reason: ${pause.reason ? JSON.stringify(pause.reason) : 'none given'}.`,
    `The pause lasts until ${new Date(pause.expiresAt).toISOString()}.`,
    'Light work (reading, editing, small commands) may go on.',
    'Do not start heavy work. Do not retry until the coordinator gives this session the turn.',
  ];
  if (!coordinator) parts.push(`No live session coordinates now. ${SUBAGENTS} Otherwise, run the \`coordinador\` skill now: it can lift the pause.`);
  else if (coordinator.session !== pause.by?.session) parts.push(`The coordinator now is ${quotedName(coordinator)}: ask it for the turn.`);
  return parts.join(' ');
}

function deny(why, permissionDecisionReason) {
  outcome = 'denied';
  cause = why;
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } }));
}

function denyReason(position, last, why) {
  let snap = null;
  try { snap = view(); } catch { /* the reason is still useful without the queue listing */ }
  const mine = snap?.waiting.findIndex((t) => t.id === ticket.id) + 1;
  const pos = mine || position || 1;
  const waiting = snap ? Math.max(snap.waiting.length, pos) : pos;
  const parts = [`Waited ${seconds(Date.now() - startedAt)} s in the RAM queue (position ${pos} of ${waiting} waiting) and was not admitted.`];
  const ownSuite = 'this session already runs heavy work (one suite per session)';
  if (last) {
    const reserved = last.reservedGb ? `, ${last.reservedGb} GB of it reserved for jobs admitted less than ${RECENT_LEASE_MS / 60000} min ago` : '';
    parts.push(last.ok
      ? `Memory is enough now (${last.freeGb} GB free, ${last.measure}${reserved}, this work needs ${needGb} GB), but ${why === 'session' ? ownSuite : 'other work is ahead in the queue or a job just started'}.`
      : `Memory is low: ${last.freeGb} GB free (${last.measure})${reserved}, this work needs ${needGb} GB.${why === 'session' ? ` Also, ${ownSuite}.` : ''}`);
  } else parts.push(`This work needs ${needGb} GB.`);
  if (procs > 1) parts.push(`That is ${procs} heavy processes at once, ${oneNeedGb} GB each: start fewer at once.`);
  if (snap?.held.length) parts.push(`Leases held by: ${snap.held.slice(0, 3).map((t) => describe(t, snap.time)).join('; ')}${snap.held.length > 3 ? `; and ${snap.held.length - 3} more` : ''}.`);
  if (last?.top?.length) parts.push(`Heaviest processes: ${last.top.slice(0, 5).map((p) => `${p.name} (pid ${p.pid}, ${p.mb} MB)`).join(', ')}.`);
  if (last?.orphans?.length) {
    try {
      recordListing(last.orphans);
      const list = last.orphans.slice(0, 10).map((p) => `${p.name} (pid ${p.pid}, ${p.mb} MB)`).join(', ');
      parts.push(`Orphan candidates (processes whose parent is gone; nothing was killed): ${list}. If you are sure they are leftovers of a dead session, run \`node ${fileURLToPath(new URL('../../tools/memcheck/memcheck.mjs', import.meta.url))} --kill <pid>,<pid>\`.`);
    } catch (e) {
      console.error(`memcheck-hook: cannot save the orphan listing: ${e.message}`);
    }
  }
  // Only a shortage calls for coordination: a place in the queue, with enough memory, solves itself. In a shortage the agent is not
  // sent to wait for the owner: telling the owner is the coordinator's part, and waiting would leave the sessions stopped.
  if (last && !last.ok) parts.push('Do not start it. Do not kill anything that is not a listed orphan.', coordination());
  else parts.push('Do not start it. Tell the owner the queue position, the free memory and the heaviest processes, and wait; do not kill anything that is not a listed orphan.');
  return parts.join(' ');
}

const denyPaused = (pause) => deny('paused', pauseReason(pause));

// The queue as it is now, or null when it cannot be read: then no suite keeps the call out here.
function lookAtQueue() {
  try {
    return view();
  } catch {
    return null;
  }
}

// Whose full suite it is, as the line of a waiting full run names it: the name of its session, quoted as the free text it is, else
// the start of the session id; a run with no session is named by its process.
function suiteOwner({ session, hookPid }) {
  if (!session) return `the full suite of a terminal (pid ${hookPid})`;
  if (session === input.session_id) return 'your own full suite';
  let name;
  try {
    name = liveRecords().find((r) => r.sessionId === session && r.name)?.name;
  } catch { /* the short id serves */ }
  return `the full suite of ${name ? JSON.stringify(name) : clean(session).slice(0, 8)}`;
}

// The deny of a call that the full suite of the ticket `by` keeps out. more is the number of suites waiting behind that one.
function denySuite(by, more) {
  const since = new Date(suiteSince(by)).toTimeString().slice(0, 5);
  // The folder is free text too, in the middle of an order: quoted, so that no word of it reads as one.
  const folder = clean(by.cwd, 300).replaceAll('"', "'") || '-';
  deniedFor = by.id;
  deny('suite', [
    `Not now: ${suiteOwner(by)} ${by.admittedAt == null ? 'waits for' : 'has'} the suite turn, in "${folder}", since ${since}.`,
    `More suites waiting: ${more}.`,
    'Light work (reading, editing, small commands) may go on.',
    `Run in the background, then repeat the command: node "${fileURLToPath(new URL('../../tools/memcheck/ramqueue.mjs', import.meta.url))}" --wait-suite`,
  ].join(' '));
}

const TAIL_BYTES = 1024 * 1024; // bounds each look: what says that a live call is over is at the very end of a log or a transcript

// The lines of the end of a file, the first of them maybe cut in the middle. Never throws: a file that is missing or cannot be
// read has none.
function tailLines(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const read = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    return tail.toString('utf8', 0, read).split('\n');
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Which of these tool_use_ids another hook denied, from the end of the run log. Only a real deny counts: a deny that is merely
// logged answers allow, and the call runs. A log that is missing or cannot be read says that nothing was denied.
function deniedElsewhere(ids) {
  const denied = new Set();
  for (const line of tailLines(path.join(guardHome(), 'logs', 'runs.jsonl'))) {
    if (!line.includes('"deny"')) continue;
    try {
      const row = JSON.parse(line);
      if (row.verdict === 'deny' && row.component !== 'memcheck-hook' && ids.includes(row.toolUseId)) denied.add(row.toolUseId);
    } catch { /* a damaged line, or the first one of the tail, cut in the middle */ }
  }
  return denied;
}

const ownCallDenied = () => typeof input.tool_use_id === 'string' && input.tool_use_id !== '' && deniedElsewhere([input.tool_use_id]).size > 0;

// The other hook's deny decides: nothing is printed, and the exit handler removes the ticket.
function leaveDenied() {
  outcome = 'denied-elsewhere';
  process.exit(0);
}

// The transcripts that can hold the result of a call of this session, each with the leases it is read for: the main one and the
// one the input names for every lease, a subagent's only for the leases admitted before it was last written. The input of a
// subagent may name its own file, in the folder beside the main transcript.
function transcriptsFor(leases) {
  const named = input.transcript_path;
  if (typeof named !== 'string' || !named) return [];
  const session = /^[\w-]+$/.test(input.session_id ?? '') ? input.session_id : null; // it becomes part of a path
  const dir = path.dirname(named);
  const fromSubagent = session && path.basename(dir) === 'subagents' && path.basename(path.dirname(dir)) === session;
  const main = fromSubagent ? path.join(dir, '..', '..', `${session}.jsonl`) : named;
  const files = new Map([[named, leases], [main, leases]]);
  if (!session) return [...files];
  const folder = path.join(path.dirname(main), session, 'subagents');
  let names = [];
  try { names = fs.readdirSync(folder); } catch { /* no subagent ran */ }
  for (const name of names) {
    const file = path.join(folder, name);
    if (!/^agent-.*\.jsonl$/.test(name) || files.has(file)) continue;
    try {
      const { mtimeMs } = fs.statSync(file);
      const since = leases.filter((t) => mtimeMs >= t.admittedAt);
      if (since.length) files.set(file, since);
    } catch { /* removed meanwhile */ }
  }
  return [...files];
}

// Which calls of these leases are over, by their result in a transcript. Only the fields of a parsed result count: transcripts
// quote other ids inside results, and rows of other types repeat the blocks of older turns.
function endedCalls(leases) {
  const ended = new Set();
  for (const [file, wanted] of transcriptsFor(leases)) {
    for (const line of tailLines(file)) {
      if (!line.includes('"tool_result"')) continue;
      try {
        const row = JSON.parse(line);
        if (row.type !== 'user' || !Array.isArray(row.message?.content)) continue;
        for (const block of row.message.content) {
          if (block?.type !== 'tool_result') continue;
          const lease = wanted.find((t) => t.toolUseId === block.tool_use_id);
          if (lease && (!lease.background || block.is_error === true)) ended.add(lease.toolUseId);
        }
      } catch { /* a damaged line, or the first one of the tail, cut in the middle */ }
    }
  }
  return ended;
}

// A call that was denied after the admission, or that ended with no release hook, left a lease nothing will end, and it holds up
// every later call of its session. Only this session's leases: another one may run under another profile, with another log and
// other transcripts. A queue failure changes nothing: the wait goes on.
function releaseEndedLeases() {
  try {
    const leases = view().held.filter((t) => t.session === ticket.session && t.toolUseId);
    if (!leases.length) return;
    const over = deniedElsewhere(leases.map((t) => t.toolUseId));
    for (const id of endedCalls(leases)) over.add(id);
    for (const id of over) releaseLease(id);
  } catch { /* the next attempt reports a queue that cannot be used */ }
}

const failedReleases = new Set(); // ids whose failed release already has its row

// Each release leaves its row at once, with the id of the released call: a hook killed before its exit writes no count. A release
// that throws does not stop the others and is tried again at every poll, so only its first failure is written.
function releaseLease(id) {
  try {
    const removed = release(id, { neverRan: true });
    released += removed;
    for (let i = 0; i < removed; i++) runLine({ queue: 'released', toolUseId: id });
  } catch (e) {
    if (!failedReleases.has(id)) runLine({ queue: 'release-failed', toolUseId: id, reason: e.message.slice(0, 200) });
    failedReleases.add(id);
  }
}

// Waits for the turn of this call, and answers with a deny when it does not come.
function gate() {
  const pause = pauseNow();
  if (pause) return denyPaused(pause);
  const found = lookAtQueue();
  const keeps = found && keptOutBy(found.suite, { session: input.session_id, tool: input.tool_name }, found.turns, found.time);
  if (keeps) {
    if (ownCallDenied()) leaveDenied(); // a call another guard denied gets no second answer
    return denySuite(keeps, found.suite.waiting.filter((t) => t !== keeps).length);
  }
  runLine({ queue: 'waiting' }); // a hook killed or cancelled from here on never runs its exit handler
  try {
    ticket = enqueue({
      session: input.session_id,
      cwd: input.cwd,
      toolUseId: input.tool_use_id,
      tool: input.tool_name,
      command: keyword ?? '',
      needGb,
      ownerPid: findOwnerPid(deadline),
      hookPid: process.pid,
      background: input.tool_input?.run_in_background === true,
    });
  } catch (e) {
    failOpen(`RAM queue unavailable, not blocking: ${e.message}`, e.message);
  }

  let last = null; // the latest successful reading
  let outdated = false; // the latest reading is from before the line moved on: it no longer says why this call waits
  let early = false; // the wait ended at the early stop
  let position = 1;
  let why = null; // why the latest attempt did not admit
  let lowSince = null;
  let waited = false;
  for (;;) {
    if (ownCallDenied()) leaveDenied();
    // No attempt without time for it: a real measurement needs up to 10 s, and nothing may be admitted after the budget.
    const left = deadline - Date.now();
    if (left <= 0 || (usesRealMeasure() && left < MIN_MEASURE_WINDOW_MS)) break;
    let r;
    try {
      r = tryAdmit(ticket.id, { deadline, measure: (gb) => ramMeasure(gb, deadline), withdrawn: ownCallDenied });
    } catch (e) {
      failOpen(`RAM queue unavailable, not blocking: ${e.message}`, e.message);
    }
    if (r.reading) {
      last = r.reading;
      outdated = false;
    }
    // A grace window after a reading means that another job was admitted since: what that reading saw has changed.
    if (r.why === 'queue' || r.why === 'session' || r.why === 'grace') outdated = true;
    if (r.position) position = r.position;
    if (r.admitted) {
      admitted = true;
      outcome = 'admitted';
      if (waited) fs.writeSync(2, `memcheck-hook: waited ${seconds(Date.now() - startedAt)}s in the RAM queue\n`);
      process.exit(0);
    }
    if (r.why === 'withdrawn') leaveDenied();
    if (r.why === 'paused') return denyPaused(r.pause);
    if (r.why === 'suite') return denySuite(r.by, r.ahead - 1); // ahead counts the one that keeps the call out
    if (r.why === 'session') releaseEndedLeases();
    // A measurement that failed with no reading yet is a failure of the check itself, not a reason to block. One that failed because
    // the time ran out is not: the call goes on to the deny below.
    if (r.why === 'measure-error' && !last && Date.now() < deadline && !/out of time/.test(r.error.message)) {
      const paused = pauseNow();
      if (paused) return denyPaused(paused);
      failOpen(`measurement failed, not blocking: ${r.error.message}`, r.error.message);
    }
    if (r.why === 'deadline') break;
    why = r.why;
    lowSince = lowSinceAfter(lowSince, r, Date.now());
    if (r.why === 'memory' && lowSince !== null && Date.now() - lowSince >= earlyStopMs() && !currentCoordinator()) {
      if (waited) waitedFor = why; // a deny at the first attempt waited for nothing
      early = true;
      break;
    }
    waited = true;
    if (why !== 'gone') waitedFor = why; // a ticket that went missing is no reason to wait: the one before it stands
    sleep(Math.max(1, Math.min(pollMs(), deadline - Date.now())));
  }

  // Not admitted in time. A waiter that never reached the head has no reading yet, and one that lost its place or saw another job
  // admitted has an outdated one: take one for the reason (its own 10 s cap).
  if (!last || outdated) {
    last = null;
    try {
      const reading = ramMeasure(needGb, Date.now() + MEASURE_TIMEOUT_MS);
      let reserved = 0;
      try { reserved = view().reservedGb; } catch { /* judged on the measurement alone */ }
      last = withReservation(reading, needGb, reserved);
    } catch { /* the reason says what is known */ }
  }
  const paused = pauseNow();
  if (paused) return denyPaused(paused);
  // The same order as the text of the reason: a shortage first, then the own suite, then the place in the queue.
  const short = Boolean(last) && !last.ok;
  deny(early ? 'early-stop' : short ? 'memory' : why === 'session' ? 'session' : 'queue', denyReason(position, last, why));
}

try {
  gate();
} catch (e) {
  outcome = 'open';
  reason = e.message;
  console.error(`memcheck-hook: failed, not blocking: ${e.message}`);
}
