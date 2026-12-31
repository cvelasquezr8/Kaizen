// The session rules: what a session with an item owes when its moment comes, with or without a closed task. The close hook hands
// each entry of the transcript to sessionFacts and asks the rules with askSession at every Stop.
// RULES is the table, one entry for each rule: { name, serves, due(facts), missing(cause, facts), command(cause, facts) }.
//   name     the rule, also listed under session-check in ../lib/hook-rules.json and in DEFAULTS below
//   serves   the id of the function the rule serves, as F61
//   due      the causes, as a list or from a generator, which keeps those it gave before a failure. Each is { item, key, ... }:
//            the folder of the item it is about, and a short stable text that names the cause, never free text of the transcript.
//            A cause with info, a fixed text plus ids, is only told: missing and command are not asked, and that text is one
//            line of the Stop, with no refusal and no decision line, once for each session, rule, item and cause key. A cause
//            may hold seen, fields with times and fixed words only, which are added to its decision line
//   missing  null when the proof is there, else the text of what is missing
//   command  the command or skill that leaves the proof: asked in both modes, and one that is no text or an empty one is a
//            failure of the cause
// What missing and command answer is printed, and that of missing logged too: fixed text plus ids, never a command the session
// ran, a path a shell would read or a secret. A value from outside, a name or a path, goes through shellWord first.
// The facts hold what the collector tells, the items, the session id and state: { get(key), change(key, next) }, the keys a
// rule keeps in the state file of the session. change hands next the value that is kept and keeps what it answers.
// A missing proof is said once for each session, rule, item and cause key, in both modes: one decision line (guard
// session-check), and in enforce mode also one line of the refusal of that Stop. What was said is kept in
// <guard home>/state/session-check/<session id>.json, before anything is said. Each write of that file reads, judges and writes
// under a lock of the session, so that two Stops at once keep one answer; a Stop with nothing to write takes none. A state that
// cannot be read, locked or written: that Stop asks nothing.
//
// The rule handoff is due when the context of the last reply of the session is over its limit, or a usage window of the
// running profile is at its stop line; its proof is a file of <item>/handoffs/ that this session wrote at that moment or
// later. The moment of a window is the first Stop that read it at its line, kept until a reading is under it or the window
// it was read in has reset or, where no reset time was read, has lasted its whole length.
// The rule archive is due when this session wrote a file of <item>/handoffs/ that is still there, at any time; its proof is a
// folder of <item>/archived-sessions/ that holds <session id>.jsonl. In one Stop, an item whose line of handoff is printed
// gets none of archive, as that line holds its command.
// Both rules count an edit tool by its call. By the shell a handoff counts when a command that did not fail names it with its
// folder, and it was last changed (the later of its ctime and creation time) while a command that gives its name ran, be it
// that one or another, also one that failed or one that names the folder apart, as in `cd handoffs && sed -i s/a/b/ <name>`.
// A command runs from its call to its result, or up to 10 minutes after a call with no result, with 2 seconds to each side; for
// handoff the calls are at the crossing or later too.
// Still wrong: a file that another session changes while such a command runs, or waits and is refused, counts, also in the 10
// minutes of a call whose result stands before it or that is written twice. Still missed: a handoff that was changed later, before the Stop, by another
// session or by a command of this one that does not hold both its folder and its name (a pattern, git pull, a cd of an earlier
// call), what a command in the background writes after its result, a handoff that only commands that failed name with its
// folder, and on Windows Copy-Item over a file that is there, as it keeps both times.
// The rule memory-fallback is due when a save of this session was lost as the memory server did not answer, with no save without
// an error after it, or the server is in its last list of failed servers with no answer after it, or when the session listed its
// deferred tools, sent no call to it, no server of that name is still connecting and the profile has none; its proof is a save
// of tools/memory-fallback after that which printed that it saved. With none of this, a last save that answered asks for the
// notes of that project the fallback holds and the server does not. A fact that is missing or has another shape asks nothing:
// with no list of the tools, it is not known that none of the server was added.
// The rule skill-eval is due when a commit of this session changed skills/<name>/SKILL.md: one that is no merge, that the HEAD
// of a folder where the session ran git commit reaches, and whose committer time is between that call and its result, with 2
// seconds to each side, or up to 10 minutes after a call with no result or one moved to the background. Of a call that failed,
// only a commit whose hash the result shows counts: another session may have made the others. A failed call that shows none is
// not asked about, though it may have made one. Still wrong: a commit that another session made in the same checkout while a call
// that worked, or one in the background, ran.
// Git is asked only for such a session, and for 10 seconds at most in all; a folder that only a shell knows, or one on a
// network share, as those of WSL are, is left out. Its proof is a decision of tools/skill-eval for that text of the skill.
// The line names the tool of the checkout that holds the commit, else that of KAIZEN_ROOT: a tool hashes its own checkout.
// With a name or a path that a shell would read, it says so in place of the command. A skill whose checkout has no cases for it
// is only told.
// The rule lesson-ladder is due when this session wrote a lesson of the library of a Kaizen checkout, a folder that holds
// CORE.md, lessons/ and checks/check-lessons.mjs: an edit tool with that path, or a shell command that can write and names it,
// whose file changed at the time of the call or later. What a command only reads does not count, whenever the file changed, as
// a checkout or a merge of the session changes the lessons of others. A command that failed counts when the file changed before
// its result, as it may write a lesson and then fail on the check of it. A relative path is read from the folder of its
// transcript entry, after the moves of the command; one that starts with a variable is not resolved, and one on a share is never
// touched. Its proof is that the ladder of that library, as it is on disk, has no problem for that file; the problems of other
// files are not told. The line names the check of KAIZEN_ROOT, not that of the checkout.
// Still held, when the file is changed after the call, as by an own checkout or another session: what awk or a script only
// reads, the source of cp and what a loop reads. Still missed: what git merge-file, xargs sed -i, git restore, git apply or git
// stash pop writes, a path with a blank inside a script, and a lesson whose key problem falls on one of the same day.
//
// node session-rules.mjs --modes <guard home>...   the mode of each rule in each home
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome, hookRules, loadConfig, logDecision, withState } from '../lib/guard-core.mjs';
import { LONGEST } from '../../tools/compliance/close-steps.mjs';
import { errorText, shellWord } from '../../tools/compliance/compliance.mjs';
import { ladder, LESSON_FILE } from '../../tools/compliance/lesson-file.mjs';
import { gitArgs, parse } from '../lib/shell-parse.mjs';
import { git, repoOf } from '../lib/written-repos.mjs';
import { costText, decision, hasCases, textHash } from '../../tools/skill-eval/skill-eval.mjs';
import { pendingNotes } from '../../tools/memory-fallback/memory-fallback.mjs';
import { CONTEXT_LIMIT, WINDOWS, readWindows, staleness } from '../lib/usage-limits.mjs';

// Loaded apart: close-rules needs modules of the metrics that the close gate runs without. Where it cannot be loaded, only a
// shell command that names a handoff cannot be judged, and the collector says why.
const { writingText } = await import('./close-rules.mjs').catch((err) => ({ writingText: () => { throw err; } }));

const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
const SHELL_TOOLS = ['Bash', 'PowerShell'];
const HANDOFFS = /handoffs(?![\w-])/i;
const MEMORY_SERVER = 'engram';
const MEMORY_TOOL = `mcp__${MEMORY_SERVER}__`;
// The calls that save what the session did.
const MEMORY_SAVES = [`${MEMORY_TOOL}mem_save`, `${MEMORY_TOOL}mem_session_summary`];
// How the error of a call starts when the server did not answer. Each was seen with a made-up server that died in the middle of a
// session: the first as the result of the call that was out (a server that cannot start is listed with it too), the second as
// the result of the next call. Another is added when it is seen. The start alone counts, as an error of the server may quote any
// text and the harness may add a hint after it; the code the client may write first is left out.
const OUTAGES = ['Connection closed', `MCP server "${MEMORY_SERVER}" is not connected`];
const ERROR_CODE = /^MCP error -32000: /;
// How the error of a call starts that the harness did not send to any server.
const NOT_SENT = '<tool_use_error>';
// A save of the file fallback: its command right after the name of the tool, on one line or continued on the next.
const FALLBACK_SAVE = /memory-fallback\.mjs["']?[\s\\`]+save(?![\w-])/;
// The line it prints once the note is written. A command that only names the tool prints none.
const FALLBACK_SAVED = /^(?:created|updated) .+\.md\r?$/m;
// The commands that move the folder of the shell.
const MOVES = new Set(['cd', 'chdir', 'pushd', 'push-location', 'set-location', 'sl', 'popd', 'pop-location']);
const GIT_PROGRAM = /(?:^|[\\/])git(?:\.exe)?$/i;
// What two clocks may differ, and how long a call with no result may have run.
const CLOCKS = 2000;
const NO_RESULT = 10 * 60_000;
// What one child of git may take, and all of them at one Stop: the hook has 30 seconds for all it does.
const CHILD_TIME = 5000;
const GIT_TIME = 10_000;
// The hash of a commit, whole or short, in the result of a call.
const HASHES = /\b[0-9a-f]{7,64}\b/g;
// A folder on a share. It is never looked at: a share that is gone answers late, and no checkout of Kaizen is on one.
const ON_SHARE = /^[\\/]{2}/;
// The common parameters of PowerShell, and one of Push-Location, whose value is the word after them.
const TAKES_VALUE = /^-(?:(?:error|warning|information|progress)action|(?:error|warning|information|out|pipeline)variable|outbuffer|stackname|ea|wa|infa|proga|ev|wv|iv|ov|ob|pv)$/i;
const SKILL_TEXTS = ':(top,glob)skills/*/SKILL.md';
// A file whose name starts with a date, as the lessons of a library do, and where a word of a command may be cut, so that a
// path inside a script is read too. The name is bounded and the word cut, so that a long one costs no more than its length.
const DATED = /\d{4}-\d{2}-\d{2}-[^\\/\r\n]{0,250}\.md/i;
const CUTS = /[\s'"`=<>|;&(),[\]]+/;
// The commands that only read what they are given, so that they write a file by a redirect alone. Without the list, a lesson that
// a command only showed held the session once its own checkout or merge changed the file. It loses what one of them writes by an
// option of its own, as git does with all but a move.
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'diff', 'wc', 'ls', 'stat', 'test', '[', 'echo', 'printf', 'read',
  'get-content', 'gc', 'type', 'select-string', 'sls', 'get-childitem', 'gci', 'get-item', 'test-path']);
// Names are compared with one kind of slash and without regard to letter case.
const slashed = (text) => text.replace(/[\\/]+/g, '/').toLowerCase();
// Whether a command holds that name whole: not as the start of a longer file name, nor after a folder whose name only ends
// the same.
const namesWhole = (text, name) => new RegExp(`(?<![\\w.-])${name.replace(/[^\w/ ]/g, '\\$&')}(?![\\w-]|\\.\\w)`).test(text);
const iso = (time) => new Date(time).toISOString();
const clock = (time) => [new Date(time).getHours(), new Date(time).getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');

const isTime = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
// A crossing of a window as the state file keeps it: the time of the first Stop that read it at its limit, and the reset time
// that reading named, or null.
const isCrossing = (held) => isObject(held) && isTime(held.at) && (held.reset === null || isTime(held.reset));

// The windows at their limit in a reading that counts, each with its crossing. A reading that counts and is under the limit
// forgets it; one that is missing or old changes nothing. A crossing is kept whole while its window lasts: a later reading may
// name the reset time a few minutes apart, and that is no new one.
function usageCrossings(state) {
  const windows = readWindows();
  const now = Date.now();
  const counting = WINDOWS.map((w) => ({ ...w, reading: windows[w.key] })).filter(({ reading }) => !staleness(reading, now));
  if (!counting.length) return [];
  // From what is kept: what to keep now, and the crossings.
  const judge = (before) => {
    const kept = { ...before };
    const crossings = [];
    for (const { key, label, limit, minutes, reading } of counting) {
      if (reading.usedPercent < limit) {
        delete kept[key];
        continue;
      }
      let held = kept[key];
      const reset = Date.parse(reading.resetsAt);
      // The window of a kept crossing ends at its reset time, or with none its whole length after the crossing at the latest; a
      // reading taken from then on is of another one. So is one that names a reset time after that end.
      const end = isCrossing(held) && (held.reset === null ? Date.parse(held.at) + minutes * 60_000 : Date.parse(held.reset));
      if (!end || end <= Date.parse(reading.readAt) || (held.reset === null && reset > end)) {
        held = kept[key] = { at: iso(now), reset: Number.isNaN(reset) ? null : iso(reset) };
      }
      // Written again from its time: a kept text may hold more than a date.
      crossings.push({ key: `${key} ${iso(held.reset ?? held.at)}`, since: Date.parse(held.at), passed: `the ${label} quota is at ${reading.usedPercent}% (stop at ${limit}%)` });
    }
    return { kept, crossings };
  };
  const before = state.get('usage') ?? {};
  let judged = judge(before);
  // Judged again on what is kept by then, as another Stop of the session may have read the same crossing first.
  if (JSON.stringify(judged.kept) !== JSON.stringify(before)) state.change('usage', (held) => (judged = judge(held)).kept);
  return judged.crossings;
}

// What a folder holds: nothing when it is not there; any other failure to read it is thrown.
function entriesOf(folder) {
  try {
    return fs.readdirSync(folder, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// When a file was last changed or put in its place: the later of the two times. The time of its content does not tell, as
// a move and cp -p keep it.
function changedAt(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? Math.max(stat.ctimeMs, stat.birthtimeMs) : 0;
}

// What shows that a call of this session wrote a file directly in <item>/handoffs/, with since at that time or later: the
// reply that crosses the limit was already over it. Undefined when nothing does. A shell command that names the file may only
// read it, or write the one of that name in another item, so one that worked has to name it with its folder, and the file was
// last changed while a command that gives its name ran: from its time to that of its result, or up to NO_RESULT after a call
// with none, with 2 seconds to each side for two clocks that differ. That command may have failed after its write. Of a shell
// command the answer is its time, that of the change, which is gone once the file changes again, and whether the call had a
// result; of an edit tool it is empty.
function handedOff(item, since, writes = new Map()) {
  const later = [...writes.values()].filter(({ at }) => since === undefined || at >= since);
  for (const entry of entriesOf(path.join(item, 'handoffs'))) {
    if (!entry.isFile()) continue;
    const named = slashed(`handoffs/${entry.name}`);
    // The path of an edit is compared from the name of the item on, as its folder may have moved since.
    const file = slashed(`/${path.basename(item)}/${named}`);
    if (later.some((write) => write.file?.endsWith(file))) return {};
    if (!later.some(({ text, failed }) => text && !failed && namesWhole(text, named))) continue;
    const changed = changedAt(path.join(item, 'handoffs', entry.name));
    const call = later.find(({ text, at, end = at + NO_RESULT }) => text && changed >= at - CLOCKS && changed <= end + CLOCKS
      && namesWhole(text, slashed(entry.name)));
    if (call) return { called: iso(call.at), changed: iso(changed), ended: call.end === undefined ? 'no-result' : 'result' };
  }
}

// A value inside a command: bare where a shell takes it as one word, else quoted. One with a character a shell acts on is
// written as data, as everywhere.
const word = (value) => (shellWord(value) === value && /[^\w./:-]/.test(value) ? `'${value}'` : shellWord(value));

// Whether a folder directly in <item>/archived-sessions/ holds the transcript of the session, from an export or from the tool.
function archivedIn(item, session) {
  const archived = path.join(item, 'archived-sessions');
  return entriesOf(archived).some((entry) => entry.isDirectory()
    && fs.lstatSync(path.join(archived, entry.name, `${session}.jsonl`), { throwIfNoEntry: false })?.isFile());
}

// A tool of Kaizen as a command names it.
const kaizenTool = (tool) => (process.env.KAIZEN_ROOT ? word(`${process.env.KAIZEN_ROOT}/${tool}`) : `<KAIZEN_ROOT>/${tool}`);

// What is said in place of a command that would name a value a shell reads, as the metrics commands of the close hook say it;
// undefined when none of the values is such a one.
function noCommandFor(values) {
  const unsafe = values.find((value) => shellWord(value) !== value);
  return unsafe === undefined ? undefined : `no command is printed, first fix the folder name in ${shellWord(unsafe)}, which holds a character a shell reads`;
}

// Whether the profile of the run has the memory server. A profile file that is not there has no server; one that cannot be read
// is thrown, with none of its content, as it may hold secrets.
function hasMemoryServer() {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  let profile;
  try { profile = JSON.parse(text); } catch { /* told below */ }
  if (!isObject(profile)) throw new Error('the profile is not valid JSON');
  return Object.hasOwn(profile.mcpServers ?? {}, MEMORY_SERVER);
}

// The command that archives the session into the item.
function archiveCommand(item, session) {
  const name = path.basename(item);
  const slug = `${name.replace(/\d{4}-\d{2}-\d{2}/g, '')}-${session.slice(0, 8)}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `node ${kaizenTool('tools/session-archive/session-archive.mjs')} --session ${word(session)} ${word(item)} --slug ${slug} --title ${word(name)} --what "<what was done>" --outputs "<files or commits>"`;
}

const shellOf = (tool) => (tool === 'PowerShell' ? 'powershell' : 'sh');

// The folder that a word of a command names, seen from another one; undefined when only the shell knows it.
function folderFrom(from, word, literal) {
  if (!literal) return undefined;
  let named = word.replace(/^~(?=$|[\\/])/, () => os.homedir());
  // Git Bash writes a drive as `/c/`.
  if (process.platform === 'win32') named = named.replace(/^\/([a-z])(?=\/|$)/i, (_, drive) => `${drive.toUpperCase()}:/`);
  if (path.isAbsolute(named)) return path.resolve(named);
  return from === undefined ? undefined : path.resolve(from, named);
}

// Where a move leaves the shell: the one word that is no option, the home folder for a bare one. Where a popd goes back to is
// not followed. PowerShell may write `-Path:<folder>`, and leaves the closing bracket of a `(cd x)` on the word.
function movedTo(from, name, { argv, literal, shell }) {
  if (name === 'popd' || name === 'pop-location') return undefined;
  if (argv.length === 1) return os.homedir();
  const words = argv.map((raw, i) => ({ word: raw.replace(/^-(?:literal)?path:/i, ''), literal: literal?.[i] !== false }))
    .slice(1).filter(({ word }, i) => !word.startsWith('-') && !(shell === 'powershell' && TAKES_VALUE.test(argv[i])) && !(shell === 'cmd' && /^\/d$/i.test(word)));
  if (words.length !== 1) return undefined;
  const { word } = words[0];
  return folderFrom(from, /[({]/.test(word) ? word : word.replace(/[)}]+$/, ''), words[0].literal);
}

// The words of a command from its git on, when it runs one: also behind rtk, winpty or a wrapper the parser cannot look into.
function gitWords({ name, argv, unreadable }) {
  if (name === 'git') return argv;
  if (name !== 'rtk' && name !== 'winpty' && (!unreadable || name === 'wsl')) return undefined;
  const at = argv.findIndex((word) => GIT_PROGRAM.test(word));
  return at < 0 ? undefined : argv.slice(at);
}

// The commands of a shell line, each with the folder the shell is in there, as far as the text says. A move inside ( ), a
// pipeline or a wrapper stays there, and ends with it.
function* placed(command, tool, cwd) {
  // Parsing a command of megabytes can outlast the hook, which then refuses nothing at all: one that long is not parsed
  // and adds nothing.
  if (command.length > LONGEST) return;
  const main = { at: cwd };
  const inner = []; // for each depth, the folder of the ( ), the pipeline or the wrapper the line is in
  for (const c of parse(command, shellOf(tool)).commands) {
    // One that has ended, or is deeper than this command, does not hold it.
    if (!c.sub) inner.length = 0;
    else inner.length = Math.min(inner.length, inner[c.depth]?.over ? c.depth : c.depth + 1);
    const here = c.sub ? inner[c.depth] ??= { at: (inner.findLast(Boolean) ?? main).at } : main;
    // The last command of a ( ), or of a text of its own.
    here.over = c.op === ')' || c.op === '';
    const name = c.name.replace(/^[({@]+/, '');
    if (MOVES.has(name)) here.at = movedTo(here.at, name, c);
    else yield { c, folder: here.at };
  }
}

// The folders where a shell line runs git commit, as far as its text says.
function commitFolders(command, tool, cwd) {
  const folders = new Set();
  for (const { c, folder: at } of placed(command, tool, typeof cwd === 'string' ? cwd : undefined)) {
    if (c.wsl) continue;
    const words = gitWords(c);
    if (!words) continue;
    const { sub, dirs, gitDir, workTree } = gitArgs(words);
    // A repository named another way than by a folder is not followed.
    if (sub !== 'commit' || gitDir !== undefined || workTree !== undefined || Object.keys(c.env).some((key) => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR)$/i.test(key))) continue;
    let folder = at;
    for (const dir of dirs) folder = folderFrom(folder, dir, c.literal?.[c.argv.indexOf(dir)] !== false);
    if (folder !== undefined && !ON_SHARE.test(folder)) folders.add(folder);
  }
  return [...folders];
}

// Git as the rule skill-eval starts it: a time limit, none of the variables of git of the caller, and nothing that a checkout
// configures is run (git() turns the file system monitor off and lets a partial clone fetch nothing).
function gitOptions(until) {
  const left = until - Date.now();
  if (left <= 0) throw new Error(`git took all of its ${GIT_TIME / 1000} seconds, and not every commit was read`);
  return {
    timeout: Math.min(CHILD_TIME, left),
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  };
}

function gitIn(dir, args, until, extra) {
  const r = git(dir, ['-c', 'core.quotePath=false', '--no-pager', ...args], { ...gitOptions(until), ...extra });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed in ${shellWord(dir)} (${r.error?.code ?? `exit ${r.status}`})`);
  return r.stdout;
}

// The skill texts that the commits of one folder changed inside one of the windows, the newest first.
function skillCommits(folder, windows, until) {
  // A folder that is gone holds no commit, and nor does one that is in no repository.
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
  const { top, failed, why } = repoOf(folder, gitOptions(until));
  if (failed) throw new Error(`git rev-parse failed in ${shellWord(folder)} (${why})`);
  // A link may lead to a share.
  if (!top || ON_SHARE.test(top)) return [];
  const since = Math.floor(Math.min(...windows.map(([from]) => from)) / 1000);
  // --ignore-missing: a repository with no commit yet has no HEAD to read.
  const log = gitIn(top, ['log', '--no-merges', '--ignore-missing', `--max-age=${since}`, '--no-renames', '--no-relative', '--no-ext-diff',
    '--no-textconv', '--no-show-signature', '--name-status', '--format=%x01%H %ct', 'HEAD', '--', SKILL_TEXTS], until);
  return log.split('\x01').flatMap((block) => {
    const [head, ...rows] = block.split('\n');
    const [commit, seconds] = head.split(' ');
    const at = Number(seconds) * 1000;
    if (!windows.some(([from, to, shown]) => at >= from && at <= to && (!shown || shown.some((hash) => commit.startsWith(hash))))) return [];
    return rows.flatMap((row) => {
      const [, status, name] = /^([A-Z])\tskills\/([^/]+)\/SKILL\.md\r?$/.exec(row) ?? [];
      return name === undefined ? [] : [{ name, at, top, commit, gone: status === 'D' }];
    });
  });
}

// The tool that records the decision: that of the checkout that holds the commit when it has one, as a tool records the text of
// its own checkout, else that of Kaizen.
function evalTool(top) {
  const tool = 'tools/skill-eval/skill-eval.mjs';
  const own = path.join(top, tool);
  return fs.existsSync(own) ? own.split(path.sep).join('/') : `${process.env.KAIZEN_ROOT || '<KAIZEN_ROOT>'}/${tool}`;
}

// The command that records the answer, or why none is printed.
function decideCommand(name, top) {
  const tool = evalTool(top);
  const none = noCommandFor([tool.replace('<KAIZEN_ROOT>', ''), name]);
  return none === undefined
    ? `node ${tool.startsWith('<') ? tool : word(tool)} decide ${word(name)} --answer no --quote "<owner words>", or --answer run --result <scored-result.json> after the run`
    : `record the answer with tools/skill-eval; ${none}`;
}

// The skills that the commits of those calls changed, each with the text the last one gave it, unless it deleted the skill. A
// folder that cannot be read leaves the others, and its failure is thrown after them.
function* changedSkills(calls) {
  const folders = new Map(); // folder -> the windows of its calls
  for (const { folders: named, start, end = start + NO_RESULT, shown } of calls) {
    for (const folder of named) folders.set(folder, [...(folders.get(folder) ?? []), [start - CLOCKS, end + CLOCKS, shown]]);
  }
  const until = Date.now() + GIT_TIME;
  let failure;
  const tried = (use) => {
    try {
      return use();
    } catch (err) {
      failure ??= err;
    }
  };
  const latest = new Map(); // skill -> the last change of each checkout
  for (const [folder, windows] of folders) {
    for (const change of tried(() => skillCommits(folder, windows, until)) ?? []) {
      const tops = latest.get(change.name) ?? new Map();
      latest.set(change.name, tops);
      if (!(tops.get(change.top)?.at >= change.at)) tops.set(change.top, change);
    }
  }
  for (const [name, tops] of latest) {
    const [last, ...others] = [...tops.values()].sort((a, b) => b.at - a.at);
    if (last.gone) continue;
    const skill = tried(() => {
      // A checkout with no cases does not hide the question of another one.
      const { top, commit } = [last, ...others].find((change) => !change.gone && hasCases(change.top, name)) ?? last;
      const bytes = gitIn(top, ['cat-file', 'blob', `${commit}:skills/${name}/SKILL.md`], until, { encoding: 'latin1' });
      return { name, top, sha256: textHash(Buffer.from(bytes, 'latin1')), cases: hasCases(top, name) };
    });
    if (skill) yield skill;
  }
  if (failure) throw failure;
}

// Whether a command only reads the files its words name: a reader, sed that does not edit in place, or git, which writes the text
// of a commit but for a move. Behind rtk, and where a variable of PowerShell takes what it prints, it is the same command.
function onlyReads(c) {
  let at = 0;
  if (c.name === 'rtk') do at += 1; while (/^(?:-|(?:proxy|bypass)$)/.test(c.argv[at] ?? ''));
  else if (c.argv[1] === '=' && c.argv[0].startsWith('$')) at = 2;
  const argv = c.argv.slice(at);
  const name = (at ? argv[0] ?? '' : c.name).toLowerCase().replace(/^[({@]+/, '');
  const words = gitWords({ ...c, name, argv });
  if (words) return gitArgs(words).sub !== 'mv';
  if (name === 'sed') return !argv.some((word) => /^(?:-[a-z]*i|--in-place)/i.test(word));
  return READERS.has(name);
}

// What of a command may name a file it writes: its words, the values it sets, where it redirects its output, and its texts, a
// heredoc or a here-string, each whole and in parts. Of one that only reads, where it redirects, and then its texts too, as
// with a pipe: a script that is run next. What is only redirected into a command is read.
function namedWords(c) {
  const targets = (wanted) => c.redirects.filter(({ op }) => wanted(op)).map(({ target }) => target);
  const written = targets((op) => op.includes('>'));
  const texts = [...c.heredocs, ...targets((op) => op === '<<<')];
  const words = onlyReads(c)
    ? [...written, ...(written.length || c.op === '|' ? texts : [])]
    : [...c.argv, ...written, ...Object.values(c.env), ...texts];
  return words.flatMap((word) => [word.replace(/^-[\w-]*[:=]/, ''), ...word.split(CUTS)]);
}

// The checkout of Kaizen whose library that folder is; undefined for any other. One on a share is never looked up.
function checkoutOf(folder) {
  if (ON_SHARE.test(folder) || path.basename(folder).toLowerCase() !== 'lessons') return undefined;
  const top = path.dirname(folder);
  return ['CORE.md', 'checks/check-lessons.mjs'].every((name) => fs.existsSync(path.join(top, name))) ? top : undefined;
}

// The same for the path of a lesson, whose name may be written in another letter case than the file has.
const libraryOf = (file) => (LESSON_FILE.test(path.basename(file).toLowerCase()) ? checkoutOf(path.dirname(file)) : undefined);

// The paths one call may have written: that of an edit tool, or those a shell command names. A copy, a move or a rename may name
// the folder and the file apart, so each file is looked for in each folder lessons/ of a checkout that its command names too. A
// word that starts with a variable is not resolved.
function writtenPaths({ edit, written, tool, cwd }) {
  if (edit) return [folderFrom(cwd, written, true)];
  const paths = new Set();
  for (const { c, folder } of placed(writingText(written, tool), tool, cwd)) {
    const words = namedWords(c).filter((word) => !/^[$%`]/.test(word));
    const resolved = (shape) => [...new Set(words.filter((word) => shape.test(word)))].map((word) => folderFrom(folder, word, true)).filter(Boolean);
    const files = resolved(/\.md$/i);
    // `.` names the folder lessons/ where the shell is in it.
    const folders = [...new Set([...resolved(/(?:^|[\\/])(?:lessons|\.)[\\/]*$/i), ...files.map((file) => path.dirname(file))])].filter(checkoutOf);
    const names = new Set(files.map((file) => path.basename(file)));
    for (const file of files) paths.add(file);
    for (const dir of folders) for (const name of names) paths.add(path.join(dir, name));
  }
  return [...paths];
}

// The bytes of a file. The error of a read, unlike that of an open, does not name it.
function readNamed(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    throw err.path ? err : new Error(`${shellWord(file)}: ${errorText(err)}`);
  }
}

// The lessons that the calls wrote, each with what the ladder of its library, as it is on disk, finds on it. A checkout that
// cannot be read leaves the others, and its failure is thrown after them.
function* writtenLessons(calls) {
  const checkouts = new Map(); // checkout -> the names written there, as the paths have them
  let failure;
  const tried = (use) => {
    try {
      return use();
    } catch (err) {
      failure ??= err;
    }
  };
  for (const call of calls) {
    for (const file of tried(() => writtenPaths(call)) ?? []) {
      const top = file && libraryOf(file);
      // A file that is gone has no time. A shell command may leave the one it names as it was, so it counts when the file changed:
      // a write lands after the time of its call.
      const at = top && tried(() => changedAt(file));
      if (!(at >= (call.edit ? 1 : call.at) && at <= (call.end ?? Infinity))) continue;
      checkouts.set(top, (checkouts.get(top) ?? new Set()).add(path.basename(file)));
    }
  }
  for (const [top, names] of checkouts) {
    yield* tried(() => {
      const folder = path.join(top, 'lessons');
      const files = fs.readdirSync(folder).filter((name) => LESSON_FILE.test(name)).map((name) => {
        const bytes = readNamed(path.join(folder, name));
        return { name, bytes, text: bytes.toString('utf8') };
      });
      const { problems } = ladder(files);
      // On a file system that ignores letter case a path may write the name another way.
      return [...names].map((written) => files.find((f) => f.name === written) ?? files.find((f) => f.name.toLowerCase() === written.toLowerCase()))
        .filter(Boolean)
        .map(({ name, bytes }) => ({ root: top, name, sha256: textHash(bytes), problem: problems.get(name) }));
    }) ?? [];
  }
  if (failure) throw failure;
}

export const RULES = [{
  name: 'lesson-ladder',
  serves: 'F04',
  // One cause for each lesson, its text and item. No library is read when no call names a lesson.
  *due({ items, lessons }) {
    if (!lessons?.size) return;
    for (const lesson of writtenLessons(lessons.values())) {
      for (const { dir } of items) yield { item: dir, key: `${lesson.name} ${lesson.sha256.slice(0, 12)}`, ...lesson };
    }
  },
  missing: ({ name, problem }) => (problem ? `${shellWord(`lessons/${name}`)} ${problem}` : null),
  command: ({ root }) => {
    const checkout = root.split(path.sep).join('/');
    const none = noCommandFor([checkout, process.env.KAIZEN_ROOT ?? '']);
    if (none !== undefined) return none;
    // The check of Kaizen: the checkout may be older than it, or the clone of a stranger.
    const check = `node ${kaizenTool('checks/check-lessons.mjs')}`;
    const at = `--kaizen-root ${word(checkout)}`;
    return `see the keys in use with ${check} --keys ${at}, correct the lesson, then run ${check} --library ${at}`;
  },
}, {
  name: 'handoff',
  serves: 'F61',
  // The context first: a usage file that cannot be read takes nothing from it.
  *due({ items, crossed, state }) {
    const inEach = (crossing) => items.map(({ dir }) => ({ item: dir, ...crossing }));
    if (crossed !== undefined) yield* inEach({ key: `context ${iso(crossed)}`, since: crossed, passed: `the context passed ${CONTEXT_LIMIT.toLocaleString('en-US')} tokens at ${clock(crossed)}` });
    for (const crossing of usageCrossings(state)) yield* inEach(crossing);
  },
  missing: ({ item, since, passed }, { writes }) => (handedOff(item, since, writes) ? null : `${passed} and no handoff was written after it`),
  // The handoff and the archive of the session, in one line: a session is held only once.
  command: ({ item }, { session }) => `run the task-rollover skill, then ${archiveCommand(item, session)}`,
}, {
  name: 'archive',
  serves: 'F62',
  *due({ items, writes }) {
    // With nothing written, no folder of an item is read.
    if (!writes) return;
    for (const { dir } of items) {
      const seen = handedOff(dir, undefined, writes);
      if (seen) yield { item: dir, key: 'handoff-written', seen };
    }
  },
  missing: ({ item }, { session }) => (archivedIn(item, session) ? null : 'a handoff was written and this session is not archived in the item'),
  command: ({ item }, { session }) => archiveCommand(item, session),
}, {
  name: 'memory-fallback',
  serves: 'F64',
  // One cause for an outage. The notes are asked only of a session whose last save answered, and never with an outage.
  *due({ items, memory = {} }) {
    const inEach = (cause) => items.map(({ dir }) => ({ item: dir, ...cause }));
    if (memory.down || memory.lost) {
      if (!memory.covered) yield* inEach({ key: 'outage', what: 'the memory server did not answer and nothing was saved after it' });
    } else if (!memory.known && memory.listed && !memory.connecting) {
      if (!memory.covered && !hasMemoryServer()) yield* inEach({ key: 'outage', what: 'this profile has no memory server and nothing was saved' });
    } else if (memory.project) {
      const { project } = memory;
      const count = pendingNotes(project).length;
      if (count) yield* inEach({ key: `pending ${project}`, project, what: `${count} ${count === 1 ? 'note of the fallback is' : 'notes of the fallback are'} not in the memory server (project ${project})` });
    }
  },
  missing: ({ what }) => what,
  command: ({ project }) => {
    const tool = `node ${kaizenTool('tools/memory-fallback/memory-fallback.mjs')}`;
    return project
      ? `${tool} pending --project ${project}, save each one with mem_save, then ${tool} carried <id> --project ${project} --version <version> --as <memory id>`
      : `${tool} save --project <project> --title "<title>" --type <type> --content "<what was decided and done>"`;
  },
}, {
  name: 'skill-eval',
  serves: 'F07',
  // One cause for each skill and item. Git is asked only when the session has a call of git commit.
  *due({ items, commits }) {
    if (!commits?.size) return;
    for (const { name, top, sha256, cases } of changedSkills(commits.values())) {
      const info = cases ? undefined : `the skill ${shellWord(name)} changed and has no cases: nothing to decide`;
      for (const { dir } of items) yield { item: dir, key: `${name} ${sha256.slice(0, 12)}`, name, top, sha256, info };
    }
  },
  missing: ({ name, sha256 }) => (decision(name, sha256) ? null : `the skill ${shellWord(name)} changed and nobody decided about its evaluation`),
  command: ({ name, top }) => `ask the owner whether to run its evaluation (${costText(name)}), then ${decideCommand(name, top)}`,
}];

const ENTRY = 'session-check';
// The mode of each rule where guards.json holds no entry for the table.
const DEFAULTS = { 'lesson-ladder': 'enforce', handoff: 'log', archive: 'log', 'memory-fallback': 'enforce', 'skill-eval': 'enforce' };

const printable = (text) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
// A thrown value may be anything at all.
function whyOf(err) {
  try {
    return err instanceof Error ? errorText(err) : String(err);
  } catch {
    return 'a value that cannot be printed';
  }
}
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The time of the first reply over the context limit since the last one under it. A reply of no model, and one whose usage
// lacks a number, says nothing of the context of the session.
function readContext(seen, entry) {
  if (entry?.type !== 'assistant' || entry.message?.model === '<synthetic>') return;
  const usage = entry.message?.usage;
  const parts = [usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens];
  const at = Date.parse(entry.timestamp);
  if (!parts.every((n) => typeof n === 'number') || Number.isNaN(at)) return;
  if (parts[0] + parts[1] + parts[2] > CONTEXT_LIMIT) seen.crossed ??= at;
  else delete seen.crossed;
}

// The calls of one entry that may have written a handoff, by their id: the time, that of the result, and the path of an edit
// tool or the text of a shell command. An edit that failed is dropped; a command may write and then fail, so it is kept as
// failed. Nothing else is kept, as a transcript may be very large.
function readWrites(seen, entry) {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return;
  for (const item of content) {
    const call = item?.type === 'tool_result' ? seen.writes?.get(item.tool_use_id) : undefined;
    // A result with no time leaves an end that no change of a file is within.
    if (call?.file && item.is_error) seen.writes.delete(item.tool_use_id);
    else if (call) Object.assign(call, { end: Date.parse(entry.timestamp), failed: Boolean(item.is_error) });
    if (item?.type !== 'tool_use') continue;
    const edit = EDIT_TOOLS.includes(item.name);
    const written = edit ? item.input?.file_path ?? item.input?.notebook_path : SHELL_TOOLS.includes(item.name) ? item.input?.command : undefined;
    if (typeof written !== 'string' || !HANDOFFS.test(written)) continue;
    const at = Date.parse(entry.timestamp);
    (seen.writes ??= new Map()).set(item.id, edit ? { at, file: slashed(written) } : { at, text: slashed(writingText(written, item.name)) });
  }
}

// The calls of one entry that may have written a lesson of a library, by their id: those whose path or command names lessons
// and a dated file. An edit that failed is dropped; a command may write and then fail, so the time of its result is kept.
function readLessons(seen, entry) {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return;
  for (const item of content) {
    const failed = item?.type === 'tool_result' && item.is_error ? seen.lessons?.get(item.tool_use_id) : undefined;
    if (failed && !failed.edit && isTime(entry.timestamp)) failed.end = Date.parse(entry.timestamp);
    else if (failed) seen.lessons.delete(item.tool_use_id);
    if (item?.type !== 'tool_use') continue;
    const edit = EDIT_TOOLS.includes(item.name);
    const written = edit ? item.input?.file_path ?? item.input?.notebook_path : SHELL_TOOLS.includes(item.name) ? item.input?.command : undefined;
    if (typeof written !== 'string' || !/lessons/i.test(written) || !DATED.test(written)) continue;
    // A shell command is judged by the time of its call.
    const at = isTime(entry.timestamp) ? Date.parse(entry.timestamp) : undefined;
    if (!edit && at === undefined) continue;
    const cwd = typeof entry.cwd === 'string' ? entry.cwd : undefined;
    (seen.lessons ??= new Map()).set(item.id, { edit, written, tool: item.name, cwd, at });
  }
}

// The text of a result of a tool, given as the content itself or as blocks. A part of another shape has none.
const textOfPart = (part) => [part, part?.text].find((text) => typeof text === 'string') ?? '';
const resultText = (content) => [content].flat().map(textOfPart).join('\n');
// A project name as the folders of the fallback have it.
const canonical = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || undefined;
// The project a save answered with: the field of the answer itself, never one of a record inside it.
function projectOf(text) {
  try {
    const { project } = JSON.parse(text);
    if (typeof project === 'string') return canonical(project);
  } catch { /* an answer of another shape names none */ }
}
const namesServer = (name) => typeof name === 'string' && name.includes(MEMORY_SERVER);

// What one entry tells of the memory server, kept in seen.memory:
//   listed      a list of the deferred tools was read
//   known       a call was sent to the server, an added tool name holds its name or a list named it as failed
//   connecting  the last list of servers still connecting holds its name
//   down        the last list of failed servers names it, and no call was answered after it
//   lost        a save failed as the server did not answer, and no save without an error came after it
//   project     the project the last save answered with
//   covered     a save of the fallback worked after that save failed or that list
//   calls       the calls of the server and of the fallback that wait for their result, by id
function readMemory(seen, entry) {
  const memory = (seen.memory ??= { calls: new Map() });
  const change = entry?.type === 'attachment' && entry.attachment?.type === 'deferred_tools_delta' ? entry.attachment : {};
  if (Array.isArray(change.addedNames)) memory.listed = true;
  // A plugin install names the tools of the server otherwise: any added name that holds its name makes it known. Only the cause
  // of a profile with no server reads that; a call counts by the exact prefix.
  if (Array.isArray(change.addedNames) && change.addedNames.some(namesServer)) memory.known = true;
  if (Array.isArray(change.pendingMcpServers)) memory.connecting = change.pendingMcpServers.some(namesServer);
  // An entry with no list says nothing of the servers.
  if (Array.isArray(change.failedMcpServers)) {
    const down = change.failedMcpServers.some((server) => server?.name === MEMORY_SERVER);
    if (down) {
      memory.known = true;
      // A later list repeats a server that is still down, or names the one that lost a save: it is the same outage.
      if (!memory.down && !memory.lost) memory.covered = false;
    }
    memory.down = down;
  }
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (item?.type === 'tool_use') {
      const command = item.input?.command;
      if (MEMORY_SAVES.includes(item.name)) memory.calls.set(item.id, 'save');
      else if (typeof item.name === 'string' && item.name.startsWith(MEMORY_TOOL)) memory.calls.set(item.id, 'call');
      else if (SHELL_TOOLS.includes(item.name) && typeof command === 'string' && FALLBACK_SAVE.test(command)) memory.calls.set(item.id, 'fallback');
    }
    const kind = item?.type === 'tool_result' ? memory.calls.get(item.tool_use_id) : undefined;
    if (!kind) continue;
    memory.calls.delete(item.tool_use_id);
    const text = resultText(item.content);
    if (kind === 'fallback') {
      if (!item.is_error && FALLBACK_SAVED.test(text)) memory.covered = true;
      continue;
    }
    if (kind === 'save') memory.project = item.is_error ? undefined : projectOf(text);
    // No server was asked: what is known of it stays, a lost save too.
    if (item.is_error && text.startsWith(NOT_SENT)) continue;
    memory.known = true;
    const said = text.replace(ERROR_CODE, '');
    const lost = Boolean(item.is_error) && OUTAGES.some((outage) => said.startsWith(outage));
    // A refusal of the server is an answer of it.
    if (!lost) memory.down = false;
    if (kind !== 'save') continue;
    // Any other save with an error saved nothing: only one without clears a lost save.
    if (lost) {
      memory.lost = true;
      memory.covered = false;
    } else if (!item.is_error) memory.lost = false;
  }
}

// The calls of git commit of the session, by the id of the call: the folders, when each was made and when its result came.
// One that runs in the background, from its start or moved there by the harness, has no result to go by. One that failed is
// kept only with the hashes its result shows.
function readCommits(seen, entry) {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (item?.type === 'tool_result') {
      const call = seen.commits?.get(item.tool_use_id);
      if (!call || call.background || entry.toolUseResult?.backgroundTaskId) continue;
      if (item.is_error) {
        call.shown = resultText(item.content).match(HASHES);
        if (!call.shown) seen.commits.delete(item.tool_use_id);
      }
      // A result with no time does not tell when the call ended.
      if (isTime(entry.timestamp)) call.end = Date.parse(entry.timestamp);
      else seen.commits.delete(item.tool_use_id);
    }
    if (item?.type !== 'tool_use' || !SHELL_TOOLS.includes(item.name)) continue;
    const command = item.input?.command;
    // Only a line that holds the word is parsed, so that a long transcript stays cheap.
    if (typeof command !== 'string' || !command.includes('commit') || !isTime(entry.timestamp)) continue;
    const folders = commitFolders(command, item.name, entry.cwd);
    if (folders.length) (seen.commits ??= new Map()).set(item.id, { folders, start: Date.parse(entry.timestamp), background: item.input.run_in_background === true });
  }
}

// What one entry of this session tells the rules, kept in seen: a rule that needs something of the transcript reads it here.
// An entry of a subagent tells nothing: it is not what the session itself did.
function readEntry(seen, entry) {
  if (entry?.isSidechain) return;
  readContext(seen, entry);
  readWrites(seen, entry);
  readMemory(seen, entry);
  readCommits(seen, entry);
  readLessons(seen, entry);
}

// The collector of one Stop: entry(entry, line) for each entry of the transcript, with its line number, then facts(found) with
// what the hook found, as { items }. An entry that names another session is a copy of it and is not read. A read that throws is
// one line, printed when the facts are asked, which is only for a session with an item; no facts are told then.
export function sessionFacts(input, read = readEntry) {
  const seen = {};
  let lost;
  return {
    entry(entry, line) {
      if (lost) return;
      try {
        if (typeof entry?.sessionId === 'string' && typeof input.session_id === 'string' && entry.sessionId !== input.session_id) return;
        read(seen, entry, line);
      } catch (err) {
        lost = printable(`task-close-check: session rules not asked: transcript line ${line} cannot be taken: ${whyOf(err)}`);
      }
    },
    facts(found) {
      if (!lost) return { ...seen, ...found };
      console.error(lost);
    },
  };
}

// { modeOf(rule), unknown } from the entry of the table in the guards.json of the guard home. It throws what loadConfig throws.
export function sessionModes() {
  if (loadConfig().guards[ENTRY]) return hookRules(ENTRY);
  return { modeOf: (rule) => DEFAULTS[rule] ?? 'log', unknown: [] };
}

// A file that is not there holds nothing yet; any other failure to read it is thrown. A rule may keep keys of its own in it.
function readState(file) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    state = {};
  }
  if (!isObject(state) || (state.said !== undefined && !isObject(state.said))) throw new Error('its content is not valid');
  return state;
}

// Written through a temporary file.
function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(state));
    // A Stop that reads the file at this very moment makes the rename fail on Windows, so it is tried again.
    for (let left = 5; ; left -= 1) {
      try {
        fs.renameSync(temporary, file);
        break;
      } catch (err) {
        if (!left || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

// Marks as said the findings that were not, and returns them. The state is read after the rules ran, so that what a rule kept
// in the file stays.
function markSaid(file, found) {
  const state = readState(file);
  const said = (state.said ??= {});
  const fresh = found.filter(({ key }) => !Object.hasOwn(said, key) && (said[key] = new Date().toISOString()));
  if (fresh.length) writeState(file, state);
  return fresh;
}

// facts: what the collector tells, with items: [{ dir, name }] of the session. modes: as sessionModes answers. home: the guard
// home that keeps what was said. Returns { refusals, lines }: the lines of the refusal, and one for each thing that is only told
// or that failed, one failure at most for a rule.
// Nothing is asked, and nothing read, with no rule or no item.
export function askSession({ rules = RULES, facts, modes, home = guardHome(), session = '' }) {
  const refusals = [];
  const lines = [];
  const say = (text) => lines.push(printable(`task-close-check: ${text}`));
  if (!rules.length || !facts?.items?.length) return { refusals, lines };
  try {
    modes ??= sessionModes();
  } catch (err) {
    say(`session rules not run: ${whyOf(err)}`);
    return { refusals, lines };
  }
  if (modes.unknown.length) say(`guards.json names no rule of ${ENTRY}: ${modes.unknown.map(shellWord).join(', ')}; ignored`);
  const file = path.join(home, 'state', ENTRY, `${String(session || 'unknown').replace(/[^\w-]/g, '_')}.json`);
  // What a rule keeps in the state file. Once it cannot be read or written, this Stop asks nothing.
  let lost;
  const kept = (use) => {
    try {
      return use();
    } catch (err) {
      lost ??= err;
      throw err;
    }
  };
  // One Stop of the session at a time writes that file, and one that cannot get its turn gives up after 3 seconds. Of the state
  // of the guards only the lock is used here, under a name of its own: nothing is kept in it.
  const locked = (use) => withState(`${ENTRY}-${session}`, use);
  const change = (key, next) => locked(() => {
    const held = readState(file);
    writeState(file, { ...held, [key]: next(held[key]) });
  });
  const state = { get: (key) => kept(() => readState(file)[key]), change: (key, next) => kept(() => change(key, next)) };
  const told = { ...facts, session, state };
  const notKept = (err) => {
    say(`session rules: nothing asked, the state of the session cannot be kept: ${whyOf(err)}`);
    return { refusals, lines };
  };
  const found = [];
  for (const rule of rules) {
    let failure;
    let others = 0;
    const fails = (where, err) => { if (failure) others += 1; else failure = `${where}: ${whyOf(err)}`; };
    try {
      for (const cause of rule.due(told)) try {
        const item = path.basename(cause.item);
        const key = `${rule.name} ${item} ${String(cause.key).replace(/[\s%]/g, (c) => encodeURIComponent(c))}`;
        // What is only told is kept under a key of its own, so that a question of the same cause is still asked.
        if (cause.info) {
          found.push({ key: `${key} info`, rule, item, info: printable(`task-close-check: ${rule.serves} in ${shellWord(item)}: ${cause.info}`) });
          continue;
        }
        const what = rule.missing(cause, told);
        if (!what) continue;
        // Asked in log mode too: a trial in that mode shows a command that fails.
        const command = rule.command(cause, told);
        if (typeof command !== 'string' || !command) throw new Error('it gives no command');
        const reason = `${rule.serves} in ${shellWord(item)}: ${what}`;
        const refusal = modes.modeOf(rule.name) === 'enforce' ? printable(`task-close-check: ${reason}: ${command}`) : undefined;
        found.push({ key, rule, item, cause: cause.key, seen: cause.seen, reason: printable(reason), refusal });
      } catch (err) {
        fails(` in ${shellWord(path.basename(String(cause?.item)))}`, err);
      }
    } catch (err) {
      fails('', err);
    }
    if (lost) return notKept(lost);
    if (failure) say(`session rule ${rule.name} failed${failure}${others ? `, and ${others} more` : ''}`);
  }
  if (!found.length) return { refusals, lines };
  let fresh;
  try {
    // Only a cause that was not said is a reason to lock; what was said is read again inside.
    const { said = {} } = readState(file);
    fresh = found.every(({ key }) => Object.hasOwn(said, key)) ? [] : locked(() => markSaid(file, found));
  } catch (err) {
    return notKept(err);
  }
  const unwritten = [];
  let why;
  for (const { rule, item, cause, seen, reason, refusal, info } of fresh) {
    if (info) {
      lines.push(info);
      continue;
    }
    // The line of the handoff of an item holds the command of its archive, so one line says both.
    const inHandoffLine = rule.name === 'archive' && fresh.some((other) => other.rule.name === 'handoff' && other.item === item && other.refusal);
    if (refusal && !inHandoffLine) refusals.push(refusal);
    try {
      logDecision({ guard: ENTRY, rule: rule.name, verdict: refusal ? 'deny' : 'would-deny', reason, session, item, serves: rule.serves, cause, ...seen });
    } catch (err) {
      why ??= whyOf(err);
      unwritten.push(`${rule.name} in ${shellWord(item)} (${cause})`);
    }
  }
  if (unwritten.length) say(`session rules: decision lines of this Stop were not written: ${why}: ${unwritten.join(', ')}`);
  return { refusals, lines };
}

// One line for each home with the mode of each rule, then the verdict: OK when the entry of every home names every rule of
// DEFAULTS and no other, and each rule has the mode it is shipped with, which is that of DEFAULTS. Returns the exit code.
function main([flag, ...homes]) {
  if (flag !== '--modes' || !homes.length || homes.includes('')) {
    console.error('usage: node session-rules.mjs --modes <guard home>...');
    return 1;
  }
  const names = Object.keys(DEFAULTS);
  const count = { enforce: 0, log: 0 };
  const wrong = [];
  for (const home of homes) {
    const shown = shellWord(home);
    try {
      // The readers of guards.json take the guard home from here.
      process.env.KAIZEN_GUARD_HOME = home;
      const { modeOf } = sessionModes();
      const entry = loadConfig().guards[ENTRY];
      console.log(`${shown}: ${names.map((name) => `${name} ${modeOf(name)}`).join(', ')}`);
      for (const name of names) count[modeOf(name)] += 1;
      const given = Object.keys(entry?.rules ?? {});
      const left = names.filter((name) => !given.includes(name));
      const unknown = given.filter((name) => !names.includes(name)).map(shellWord);
      if (!entry) wrong.push(`${shown}: no ${ENTRY} entry`);
      else if (left.length) wrong.push(`${shown}: leaves out ${left.join(', ')}`);
      if (unknown.length) wrong.push(`${shown}: unknown ${unknown.join(', ')}`);
      for (const name of names) if (modeOf(name) !== DEFAULTS[name]) wrong.push(`${shown}: not as shipped ${name} ${modeOf(name)}`);
    } catch (err) {
      wrong.push(`${shown}: ${whyOf(err)}`);
    }
  }
  console.log(printable(wrong.length ? `MODES FAIL ${wrong.join('; ')}` : `MODES OK ${homes.length}: ${count.enforce} enforce, ${count.log} log`));
  return wrong.length ? 1 : 0;
}

// Node loads a script by its real path, so the path it was started by is resolved too: it may go through a junction or a link.
const real = (file) => fs.realpathSync.native(file);
if (process.argv[1] && fs.existsSync(process.argv[1]) && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
