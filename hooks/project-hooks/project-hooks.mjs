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
const NAMED_MAX = 20; // of the items not as recorded, so that their line keeps its commands whole
const MAX_COMMAND = 32767; // of a line that can pass as the project command; no person types a longer one, and none longer is matched
// What a matcher is compared with. A prompt and a stop have nothing, so a matcher there is ignored.
const MATCHED = { PreToolUse: 'tool_name', PostToolUse: 'tool_name', SessionStart: 'source', SubagentStart: 'agent_type' };
const TEXT_EVENTS = ['UserPromptSubmit', 'SessionStart']; // where Claude Code reads plain text
const LIST_EVENTS = ['SessionStart', 'SubagentStart'];
const TAKEN = ['hookEventName', 'permissionDecision', 'permissionDecisionReason', 'additionalContext'];

// What the line of the project command may hold, one form per shell: one "cd <folder>" before it, joined by && or ;, then
// node <path that ends in tools/project/project.mjs>, one of its commands (link, add, remove, list, check), words that are plain or
// in quotes with nothing the shell would expand, and at the end 2>&1 or a redirect to the sink of the shell. It may go on to the
// next line with the mark of the shell, after a blank. Anything else goes to the hooks, also where it would do no harm: a line
// refused costs another try, and one wrongly passed runs what no hook has seen.
// A quoted path holds no line break and no double quote: Bash takes a backslash and a line break out of double quotes, and
// PowerShell 5.1 hands a quote inside single quotes to a program as it is, so node could get an option or another file. In a word
// after the command such a quote only changes what the project command is given.
const PLAIN = '\\p{L}\\p{N}_./:~=+\\-'; // characters that neither shell reads as more than part of a word
const toolFile = (slash) => `tools${slash}+project${slash}+project\\.mjs`;
function projectLine({ fold, single, double, doublePath, plain, slash, escaped, sink }) {
  const gap = `[ \\t](?:[ \\t]|${fold})*`;
  const word = `(?:'${single}*'|"${double}*"|[${plain}]${escaped})+`;
  const quotedPath = (quote, inside) => `${quote}(?:(?:(?!["\\r\\n])${inside})*[\\\\/])?${toolFile('[\\\\/]')}${quote}`;
  // A path that starts with - would be read as an option of node.
  const file = `(?!['"]?-)(?:${quotedPath("'", single)}|${quotedPath('"', doublePath)}|(?:[${plain}]*${slash})?${toolFile(slash)})`;
  const cd = `(?:cd${gap}${word}(?:${gap})?(?:&&|;)(?:${gap})?)?`;
  const command = `node${gap}${file}${gap}(?:link|add|remove|list|check)(?:${gap}${word})*`;
  return new RegExp(`^(?:${gap})?${cd}${command}(?:${gap}(?:2>&1|${sink}))*[ \\t\\r\\n]*$`, 'u');
}
const PROJECT_LINE = {
  // In double quotes a backslash takes the next character with it, and \' outside quotes is a quote mark, as in 'it'\''s'.
  sh: projectLine({
    fold: '\\\\\\n', single: "[^']", double: '(?:[^"\\\\$`]|\\\\[^])', doublePath: '[^"$`]',
    plain: `${PLAIN},`, slash: '/', escaped: "|\\\\'", sink: '[12]?>[ \\t]*/dev/null',
  }),
  // PowerShell takes the typographic quotes as quotes, and a backslash as a plain character.
  powershell: projectLine({
    fold: '`\\r?\\n', single: "[^'\\u2018-\\u201B]", double: '[^"$`\\u201C-\\u201E]', doublePath: '[^"$`\\u201C-\\u201E]',
    plain: `${PLAIN}\\\\`, slash: '[\\\\/]', escaped: '', sink: '[12*]?>[ \\t]*\\$null',
  }),
};

// Control and format characters and the two separators could hide text, turn it round or start a new line, and the other
// characters that show nothing could hide it too.
const printable = (text) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, '?');
// The first `room` characters at most, never half of one that takes two code units.
const upTo = (text, room) => text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '');
const short = (text) => (text.length > LINE_MAX ? `${upTo(text, LINE_MAX - 3)}...` : text);
const slashed = (p) => p.replaceAll('\\', '/');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// What a hook says is cleaned like any line, and what follows its first line is indented, so only a real tag or a line of the list
// starts at the margin. Line breaks and tabs stay, and the mark that makes a sign an emoji.
const own = (text) => text.replace(/\r\n?/g, '\n').replace(/[^\n\t\uFE0F]+/g, printable).replaceAll('\n', '\n  ');
const tagged = (name, text) => `[project hook ${name}] ${own(text)}`;
const say = (line) => { try { fs.writeSync(2, `project-hooks: ${short(printable(line))}\n`); } catch { /* nobody to tell */ } };

const record = { session: '', toolUseId: null, verdict: 'ok' };
const failure = (verdict, line) => { record.verdict = verdict; say(line); };
// The run log takes a fixed word for the cause of an error. The message, which may quote anything, goes to stderr only.
const fault = (cause, line) => { record.cause = cause; failure('error', line); };
const print = (answer) => { fs.writeSync(1, JSON.stringify({ hookSpecificOutput: answer })); };
// A session that starts is told in its text too: nothing else would show it that it has no hook and no list.
function tellStart(event, why) {
  if (event === 'SessionStart') print({ hookEventName: event, additionalContext: short(printable(`No project hook, script or skill is used until this is repaired: ${why}`)) });
}

// Throws for a matcher that is no regular expression.
function fits(matcher, subject) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  if (/^[\w\- ,|]+$/.test(matcher)) return matcher.split(/[|,]/).some((name) => name.trim() === subject);
  return new RegExp(matcher).test(subject);
}

// Whether the call is the project command alone. No hook runs for it, so that one which denies everything can still be removed.
function isProjectCommand({ tool_name: tool, tool_input: given }) {
  const line = tool === 'Bash' ? PROJECT_LINE.sh : tool === 'PowerShell' ? PROJECT_LINE.powershell : null;
  const command = given?.command;
  return line !== null && typeof command === 'string' && command.length <= MAX_COMMAND && line.test(command);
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
      for (const stream of child.stdio ?? []) stream?.destroy(); // a start that failed late leaves none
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

// What a hook that failed said about it: the line that names the error, or else its first one.
function errorLine(stderr) {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /^\w*(Error|Exception)\b/.test(l)) ?? lines[0];
}

// What is taken from a hook that ran: { decision, reason, text, dropped }, or { why, error } when nothing is.
function taken(event, { why, code, signal, stdout, stderr }) {
  if (why) return { why };
  if (signal) return { why: `signal ${signal}`, error: errorLine(stderr) };
  if (code === 2) return event === 'PreToolUse' ? { decision: 'deny', reason: stderr.trim() } : { dropped: ['its exit 2, a deny, which counts only before a tool call'] };
  if (code !== 0) return { why: `exit ${code}`, error: errorLine(stderr) };
  const out = stdout.trim();
  if (!out) return {};
  let json;
  try {
    json = JSON.parse(out);
  } catch {
    if (out.startsWith('{') && out.endsWith('}')) return { why: 'output that is not JSON' };
    // Said without the text: a deny may be in it, and the hook would look as if it had nothing to say.
    return TEXT_EVENTS.includes(event) ? { text: out } : { dropped: ['text that is not JSON'] };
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

// A banner of signs, the mode line of an editor and an order to a linter say nothing about a script.
const saysSomething = (line) => /[\p{L}\p{N}]/u.test(line) && !/-\*-|^eslint-/.test(line);

// The line about a script: the first comment line that says something, the shebang aside. A block comment counts when it comes first.
function scriptLine(text) {
  const body = text.replace(/^\uFEFF?(#!.*)?/, '');
  const block = /^\s*\/\*([\s\S]*?)\*\//.exec(body)?.[1] ?? '';
  const inBlock = block.split('\n').map((l) => l.replace(/^\s*\*+/, ''));
  const inLines = Array.from(body.matchAll(/^[ \t]*(?:\/\/+|#+)(.*)$/gm), (m) => m[1]);
  return [...inBlock, ...inLines].map((l) => l.trim()).find(saysSomething) ?? '';
}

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
  const named = `${bad.slice(0, NAMED_MAX).join(', ')}${bad.length > NAMED_MAX ? ` and ${bad.length - NAMED_MAX} more` : ''}`;
  // The commands come before the names: they are what has to be there.
  return { lines, last: [`Project ${project.id} has items that the store does not hold as recorded, so they are not run and not listed. To add one again: ${command} add; to take it out: ${command} remove --id ${project.id} --name <name>. The items: ${named}.`] };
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
  return upTo([...kept, note(lines.length - kept.length), ...last].join('\n'), room);
}

const cut = (text, room) => (text.length <= room ? text : `${upTo(text, room - CUT.length)}${CUT}`);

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
  if (!isObject(input)) return fault('bad-input', 'the input is not a JSON object');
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
  if (problem) {
    fault('bad-registry', problem);
    return tellStart(event, problem);
  }
  // Only where the session started: the current folder moves, and the session stays the one of its project.
  const folder = process.env.CLAUDE_PROJECT_DIR;
  if (!folder) return failure('no-project-dir', 'CLAUDE_PROJECT_DIR is not set, so no project can be told and no project hook runs');
  const { project, ambiguous } = projectOf(folder, projects);
  if (ambiguous) {
    const why = `the folder of this session matches projects ${ambiguous.join(' and ')}`;
    failure('ambiguous', `${why}, so no project hook runs`);
    return tellStart(event, why);
  }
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
  // Before the call and after it: the two events of a tool.
  if (MATCHED[event] === 'tool_name' && hooks.length && isProjectCommand(input)) {
    record.verdict = 'project-command';
    hooks = [];
  }

  // A session started from a git hook carries the variables of that repository, which would send the git of a hook there. The
  // settings (GIT_CONFIG...) choose no repository and stay. What is written to the file of CLAUDE_ENV_FILE changes the later
  // commands of the session, which is more than a project hook may do.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_(?!CONFIG)|CLAUDE_ENV_FILE$)/i.test(k)));
  const said = (await Promise.all(hooks.map(async (item) => {
    const state = stateOf(item);
    if (state !== 'ok') return { name: item.name, why: state };
    const ended = await run(path.join(dirOf(item), `${item.name}.mjs`), bytes, env, item.timeoutS ?? TIMEOUT_S);
    return { name: item.name, ...taken(event, ended) };
  }))).filter(({ name, why, error, dropped }) => {
    if (why) {
      skip(name, why, error ? `${why}: ${error}` : why);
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
  print(answer);
}

try {
  await main();
} catch (e) {
  fault('exception', e.message);
}
try {
  const { logRun } = await import('../lib/guard-core.mjs');
  logRun('project-hooks', { ...record, ms: Math.round(performance.now()) });
} catch { /* without the library there is no run log to say it in */ }
