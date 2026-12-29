#!/usr/bin/env node
// class: advisory - it passes on the hooks of one project; a failure here must never block a call, a prompt or a session.
// Runs the hooks that the store records for the project of the session, forwards what they may say (deny, ask, added text), and lists
// the skills and scripts of that project at the start of a session and of a subagent. Exit 0 always. See README.md in this folder.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TIMEOUT_S = 10; // of a hook that records none
const MAX_OUTPUT = 1024 * 1024; // of one hook, both streams
const DRAIN_MS = 200; // after the exit of a hook, for what is still in its pipes
const MAX_TEXT = 9000; // Claude Code cuts a text at 10,000 characters and does not say which part
const LINE_MAX = 300;
const CUT = '\n[cut: the rest does not fit]';
// What a matcher is compared with. A prompt and a stop have nothing, so a matcher there is ignored.
const MATCHED = { PreToolUse: 'tool_name', PostToolUse: 'tool_name', SessionStart: 'source', SubagentStart: 'agent_type' };
const TEXT_EVENTS = ['UserPromptSubmit', 'SessionStart']; // where Claude Code reads plain text
const LIST_EVENTS = ['SessionStart', 'SubagentStart'];
const TAKEN = ['hookEventName', 'permissionDecision', 'permissionDecisionReason', 'additionalContext'];
// The parser gives no trace of a redirect or an assignment on a part of a line that names no program ({ ...; } > f, X=1; ...), so
// these are looked for in the text of the line, once what is quoted or a comment is out of it.
const QUOTED = {
  sh: /\\.|'[^']*'|"(?:\\.|[^"\\])*"|(?<![^\s;&|()])#[^\n]*/gs,
  powershell: /`.|'[^']*'|"(?:`.|[^"`])*"|(?<![^\s;&|()])#[^\n]*/gs,
};
// A redirect that reaches no file: a copy of a descriptor, or the sink of the shell.
const NO_FILE = {
  sh: /(\d?>&\d|\d?>\s*\/dev\/null)(?![^\s;&|)])/g,
  powershell: /([\d*]?>&\d|[\d*]?>\s*\$null)(?![^\s;&|)])/gi,
};
// A redirect, a heredoc, a here-string of either shell, or a word that assigns.
const MORE_THAN_A_COMMAND = /[<>]|@["']|(?<![^\s;&|(){}])[a-z_]\w*(\[[^\]]*\])?\+?=/i;

// Control and format characters and the two separators could hide text, turn it round or start a new line, and the other
// characters that show nothing could hide it too.
const printable = (text) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, '?');
const short = (text) => (text.length > LINE_MAX ? `${text.slice(0, LINE_MAX - 3)}...` : text);
const slashed = (p) => p.replaceAll('\\', '/');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const tagged = (name, text) => `[project hook ${name}] ${text}`;
const say = (line) => { try { fs.writeSync(2, `project-hooks: ${short(printable(line))}\n`); } catch { /* nobody to tell */ } };

const record = { session: '', toolUseId: null, verdict: 'ok' };
const failure = (verdict, line) => { record.verdict = verdict; say(line); };

// Throws for a matcher that is no regular expression.
function fits(matcher, subject) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  if (/^[\w\- ,|]+$/.test(matcher)) return matcher.split(/[|,]/).some((name) => name.trim() === subject);
  return new RegExp(matcher).test(subject);
}

// Whether the call is the project command and nothing else. No hook runs for it, so that one which denies everything can still be
// removed. A line that cannot be read whole, or that does anything more, is for the hooks: naming the file does not switch them off.
async function isProjectCommand({ tool_name: tool, tool_input: given }) {
  if ((tool !== 'Bash' && tool !== 'PowerShell') || typeof given?.command !== 'string') return false;
  const { parse } = await import('../lib/shell-parse.mjs');
  const shell = tool === 'PowerShell' ? 'powershell' : 'sh';
  // A here-string of PowerShell starts with a quote, so its mark is kept.
  const bare = given.command.replace(QUOTED[shell], (quoted, at, line) => (line[at - 1] === '@' ? quoted : '_')).replace(NO_FILE[shell], ' ');
  if (MORE_THAN_A_COMMAND.test(bare)) return false;
  const { commands, unknown } = parse(given.command, shell);
  const isTool = (c) => c.name === 'node' && c.literal[0] && c.literal[1] && /(^|\/)tools\/project\/project\.mjs$/.test(slashed(c.argv[1]));
  const plain = (c) => !Object.keys(c.env).length && (isTool(c) || (c.name === 'cd' && c.argv.length === 2));
  return !unknown && commands.some(isTool) && commands.every(plain);
}

// One hook as a process of its own: { code, signal, stdout, stderr }, or { why } when nothing of it is taken. It ends at the exit of
// the hook or at its limit, never at the close of its pipes: a process the hook left behind can hold those open for hours.
function run(file, input, env, seconds) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [file], { env, windowsHide: true });
    } catch (e) {
      return resolve({ why: `did not start (${e.code ?? e.name})` });
    }
    const read = { stdout: [], stderr: [] };
    let size = 0;
    let done = false;
    let drain;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      clearTimeout(drain);
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
      resolve(result);
    };
    const drop = (why) => {
      child.kill('SIGKILL');
      finish({ why });
    };
    const limit = setTimeout(drop, seconds * 1000, 'over its time limit');
    const ended = (code, signal) => finish({ code, signal, stdout: Buffer.concat(read.stdout).toString(), stderr: Buffer.concat(read.stderr).toString() });
    for (const name of ['stdout', 'stderr']) {
      child[name]?.on('error', () => {});
      child[name]?.on('data', (data) => {
        size += data.length;
        if (size > MAX_OUTPUT) drop('too much output');
        else read[name].push(data);
      });
    }
    child.stdin?.on('error', () => {}); // a hook that does not read its input closes it
    child.stdin?.end(input);
    child.on('error', (e) => finish({ why: `did not start (${e.code ?? e.name})` }));
    child.on('exit', (code, signal) => {
      clearTimeout(limit);
      drain = setTimeout(() => setImmediate(ended, code, signal), DRAIN_MS);
    });
    child.on('close', ended);
  });
}

// What is taken from a hook that ran: { decision, reason, text, dropped }, or { why } when nothing is.
function taken(event, { why, code, signal, stdout, stderr }) {
  if (why) return { why };
  if (signal) return { why: `signal ${signal}` };
  if (code === 2) return event === 'PreToolUse' ? { decision: 'deny', reason: stderr.trim() } : { dropped: ['its exit 2, a deny, which counts only before a tool call'] };
  if (code !== 0) return { why: `exit ${code}` };
  const out = stdout.trim();
  if (!out) return {};
  let json;
  try {
    json = JSON.parse(out);
  } catch {
    if (out.startsWith('{') && out.endsWith('}')) return { why: 'output that is not JSON' };
    return TEXT_EVENTS.includes(event) ? { text: out } : {};
  }
  if (!isObject(json)) return { why: 'JSON that is no object' };
  const { hookSpecificOutput: own = {}, ...rest } = json;
  const fields = isObject(own) ? own : {};
  if (fields.hookEventName !== undefined && fields.hookEventName !== event) return { why: 'JSON for another event' };
  const { permissionDecision: decision, permissionDecisionReason: reason, additionalContext: text } = fields;
  const dropped = [...Object.keys(rest), ...(isObject(own) ? [] : ['hookSpecificOutput']), ...Object.keys(fields).filter((k) => !TAKEN.includes(k))];
  const decides = event === 'PreToolUse' && (decision === 'deny' || decision === 'ask');
  if (!decides) dropped.unshift(...['permissionDecision', 'permissionDecisionReason'].filter((k) => fields[k] !== undefined));
  if (text !== undefined && typeof text !== 'string') dropped.push('additionalContext');
  return { dropped, ...(decides && { decision, reason: typeof reason === 'string' ? reason : '' }), ...(typeof text === 'string' && { text }) };
}

// The line about a skill: the `description` of its SKILL.md, on the same line, quoted or not, or folded on the next indented lines.
function skillLine(text) {
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const value = /^description:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/m.exec(head)?.[1] ?? '';
  return value.replace(/^[>|][-+\d]*/, '').replace(/[ \t\r\n]+/g, ' ').trim().replace(/^(["'])(.*)\1$/, '$2');
}

// The line about a script: its first comment line, the shebang aside.
const scriptLine = (text) => /^[ \t]*(?:\/\/+|#+)[ \t]*(\S.*)$/m.exec(text.replace(/^\uFEFF?(#!.*)?/, ''))?.[1].trim() ?? '';

function listed(dir, item) {
  const file = item.type === 'skill' ? 'SKILL.md' : item.files.find((f) => !f.includes('/') && path.parse(f).name === item.name);
  const at = path.join(dir, file);
  const about = short(printable((item.type === 'skill' ? skillLine : scriptLine)(fs.readFileSync(at, 'utf8'))));
  return `${item.type} ${item.name}${about ? `: ${about}` : ''} - ${printable(slashed(at))}`;
}

// The lines of the list of one project; `dirOf` and `stateOf` read the store. `notOk` also names what does not run.
function listLines(project, dirOf, stateOf, notOk) {
  // A file that cannot be read takes out its own line: what the hooks of the call answered is still said.
  const usable = project.items.filter((i) => i.type !== 'hook' && stateOf(i) === 'ok').flatMap((i) => {
    try {
      return [listed(dirOf(i), i)];
    } catch {
      say(`${i.type} ${i.name} not listed: its file cannot be read`);
      return [];
    }
  });
  const heading = `Skills and scripts of project ${project.id}. They belong to this project only and are not in the / menu; read the file before you use one:`;
  const lines = usable.length ? [heading, ...usable] : [];
  const bad = notOk ? project.items.filter((i) => stateOf(i) !== 'ok').map((i) => `${i.type} ${i.name} (${stateOf(i)})`) : [];
  if (!bad.length) return { lines, last: [] };
  const command = `node "${slashed(fileURLToPath(new URL('../../tools/project/project.mjs', import.meta.url)))}"`;
  return { lines, last: [`Project ${project.id}, not run and not listed, because the store does not hold them as recorded: ${bad.join(', ')}. To add one again: ${command} add; to take it out: ${command} remove --id ${project.id} --name <name>.`] };
}

// At most `room` characters of whole lines: the ones left out are counted, and `last` stays.
function fitList({ lines, last }, room) {
  const whole = [...lines, ...last].join('\n');
  if (whole.length <= room) return whole;
  const note = (n) => `(${n} more lines left out: the list is too long)`;
  let used = [note(lines.length), ...last].join('\n').length;
  const kept = [];
  for (const line of lines) {
    if (used + line.length + 1 > room) break;
    used += line.length + 1;
    kept.push(line);
  }
  return [...kept, note(lines.length - kept.length), ...last].join('\n').slice(0, room);
}

const cut = (text, room) => (text.length <= room ? text : `${text.slice(0, room - CUT.length)}${CUT}`);

// The one answer: a deny wins over an ask, and the list comes before the texts of the hooks and is what is kept when room is short.
function answerOf(event, said, list) {
  const decision = ['deny', 'ask'].find((d) => said.some((s) => s.decision === d));
  const reasons = said.filter((s) => s.decision && s.decision === decision).map((s) => tagged(s.name, s.reason.trim() || 'it gave no reason')).join('\n');
  const texts = said.filter((s) => s.text?.trim()).map((s) => tagged(s.name, s.text.trim())).join('\n');
  const reason = cut(reasons, MAX_TEXT - (texts ? CUT.length : 0));
  const room = MAX_TEXT - reason.length;
  const head = list.lines.length || list.last.length ? fitList(list, room - (texts ? CUT.length + 1 : 0)) : '';
  const context = [head, texts && cut(texts, room - (head ? head.length + 1 : 0))].filter(Boolean).join('\n');
  if (!decision && !context) return null;
  return {
    hookEventName: event,
    ...(decision && { permissionDecision: decision, permissionDecisionReason: reason }),
    ...(context && { additionalContext: context }),
  };
}

async function main() {
  const bytes = fs.readFileSync(0);
  let input;
  try { input = JSON.parse(bytes.toString()); } catch { /* said below, without quoting it */ }
  if (!isObject(input)) return failure('error', 'the input is not a JSON object');
  record.session = input.session_id;
  if (typeof input.tool_use_id === 'string') record.toolUseId = input.tool_use_id;

  const { EVENTS, itemDir, itemState, projectOf, readRegistry, storeDir } = await import('../lib/project-store.mjs');
  const event = input.hook_event_name;
  if (!EVENTS.includes(event)) return;
  const store = storeDir(os.homedir());
  const { projects, problem, missing } = readRegistry(store);
  if (missing) {
    record.verdict = 'no-store';
    return;
  }
  if (problem) return failure('error', problem);
  // Only where the session started: the current folder moves, and the session stays the one of its project.
  const folder = process.env.CLAUDE_PROJECT_DIR;
  if (!folder) return failure('no-project-dir', 'CLAUDE_PROJECT_DIR is not set, so no project can be told and no project hook runs');
  const { project, ambiguous } = projectOf(folder, projects);
  if (ambiguous) return failure('ambiguous', `the folder of this session matches projects ${ambiguous.join(' and ')}, so no project hook runs`);
  if (!project) return;
  record.project = project.id;
  record.ran = 0;
  record.skipped = [];
  const skip = (name, reason, line = reason) => {
    record.skipped.push(`${name}:${reason}`);
    say(`hook ${name} skipped: ${line}`);
  };

  const dirOf = (item) => itemDir(store, project.id, item);
  const states = new Map();
  const stateOf = (item) => states.get(item) ?? states.set(item, itemState(store, project.id, item)).get(item);
  let hooks = project.items.filter((item) => {
    if (item.type !== 'hook' || item.event !== event) return false;
    if (!MATCHED[event]) return true;
    try {
      return fits(item.matcher, String(input[MATCHED[event]] ?? ''));
    } catch {
      skip(item.name, 'a matcher that is no regular expression');
      return false;
    }
  });
  if (event === 'PreToolUse' && hooks.length && await isProjectCommand(input)) {
    record.verdict = 'project-command';
    hooks = [];
  }

  // A session started from a git hook carries the variables of that repository, which would send the git of a hook there. The
  // settings (GIT_CONFIG...) choose no repository and stay.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(?!CONFIG)/i.test(k)));
  const said = (await Promise.all(hooks.map(async (item) => {
    const state = stateOf(item);
    if (state !== 'ok') return { name: item.name, why: state };
    const ended = await run(path.join(dirOf(item), `${item.name}.mjs`), bytes, env, item.timeoutS ?? TIMEOUT_S);
    return { name: item.name, ...taken(event, ended) };
  }))).filter(({ name, why, dropped }) => {
    if (why) {
      skip(name, why);
      return false;
    }
    record.ran++;
    if (dropped?.length) say(`hook ${name}: dropped ${dropped.join(', ')}`);
    return true;
  });
  // A second stop in a row: what a hook says there would keep the conversation going without end.
  const forwarded = event === 'Stop' && input.stop_hook_active === true ? [] : said;

  const list = LIST_EVENTS.includes(event) ? listLines(project, dirOf, stateOf, event === 'SessionStart') : { lines: [], last: [] };
  const answer = answerOf(event, forwarded, list);
  if (!answer) return;
  if (answer.permissionDecision) record.verdict = answer.permissionDecision;
  fs.writeSync(1, JSON.stringify({ hookSpecificOutput: answer }));
}

try {
  await main();
} catch (e) {
  failure('error', e.message);
}
try {
  const { logRun } = await import('../lib/guard-core.mjs');
  logRun('project-hooks', { ...record, ms: Math.round(performance.now()) });
} catch { /* without the library there is no run log to say it in */ }
