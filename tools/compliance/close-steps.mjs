// The steps a task closed by a session still lacks, as the lines the close hook prints. Pure: data in, answers out; the hook
// reads the transcript, the board, the ledger and the records.
import path from 'node:path';
import { shellWord } from './compliance.mjs';

const MARK = 'close steps: ';
// How many characters may stand between a task id and the word `done` in a command that closes the task.
const REACH = 160;
const DONE = /(?<![A-Za-z0-9_])done(?![A-Za-z0-9_])/gi;
// The name stands alone: `mySTATUS.md.bak` is another file.
const BOARD = /(?<![\w.-])STATUS\.md(?![\w-]|\.\w)/;
// A redirection, a substitution or the name of a program that can write. No shell is parsed: a command that holds one of
// them is taken to write, as a line too many costs less than a missed close.
const MAY_WRITE = /[>`]|\$\(|(?<![\w.-])(?:tee|node|python3?|perl|powershell|pwsh|set-content|out-file|cp|mv|git)(?![\w-])/i;
const IN_PLACE = /(?<![\w.-])sed\s+(?:[^|;&\r\n]*\s)?(?:--in-place|-[A-Za-z]*i)/;
const READERS = new Set(['grep', 'rg', 'cat', 'head', 'tail', 'sed', 'awk', 'wc', 'sort', 'cut', 'ls']);

export function readsOnly(command) {
  if (MAY_WRITE.test(command) || IN_PLACE.test(command)) return false;
  // Quoted text is an argument: a separator inside it starts no command.
  const commands = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'q').split(/[|;&\r\n]+/).filter((c) => c.trim());
  return commands.length > 0 && commands.every((c) => READERS.has(c.trim().split(/\s+/)[0]));
}

// Whether one of the commands may have set the row of the task to done. word: the task id as a whole word.
export function closedByShell(commands, word) {
  const ids = new RegExp(word.source, 'g');
  return commands.some((command) => {
    if (!BOARD.test(command) || readsOnly(command)) return false;
    const dones = [...command.matchAll(DONE)];
    return [...command.matchAll(ids)].some((id) => dones.some((done) => Math.max(done.index - id.index - id[0].length, id.index - done.index - done[0].length) <= REACH));
  });
}

// A close row older than the session: the task was closed before it began.
export const olderClose = (ledger, id, start) => ledger.some((x) => x.kind === 'close' && x.task === id && Date.parse(x.time) < start);

// Records of the validator runs of a plan: the trace needs at least one, and a PASS verdict in the header of each. The output
// below the header may quote any verdict.
export const passed = (records) => records.length > 0 && records.every((r) => /^verdict: PASS\r?$/m.test(r.split(/^--- output\r?$/m)[0]));

// Documents are due when the task delivered a feature or a migration, or when it ended the last open row of the board.
export const docsDue = (states, ledger, id) => states.every((s) => s === 'done' || s === 'dropped')
  || ledger.some((x) => x.kind === 'task' && x.task === id && (x.type === 'product feature' || x.type === 'migration'));

// The lines of this module that hook texts hold, whatever the harness wrote before them on the line.
export const hookLines = (texts) => texts.flatMap((t) => t.split(/\r?\n/)).filter((l) => l.includes(MARK)).map((l) => l.slice(l.indexOf(MARK)));

const SKILLS = {
  'verification-before-completion': 'use the skill verification-before-completion before you call the work done.',
  'table-tasks': 'use the skill table-tasks to show the task table of the item.',
  docs: 'use the skill docs to write the technical and the business document of the topic.',
};

// The command is quoted as the metrics commands are: a name a shell acts on gets no command.
function validatorLine({ id, dir }, tool) {
  const [item, script] = [dir, tool].map((p) => p.split(path.sep).join('/'));
  const unsafe = [item, script, id].find((p) => shellWord(p) !== p);
  const what = unsafe
    ? `no command is printed, first fix the name in ${shellWord(unsafe)}, which holds a character a shell reads`
    : `its validator is not recorded as passed, so run node '${script}' '${item}' '${id}'`;
  return `${MARK}${shellWord(id)}: run-validator: ${what}`;
}

// tasks: [{ id, dir, validate, docs }]. used: the names of the skills the session called. said: the lines the session already
// holds, which are not repeated. One run-validator line per task; each skill once per session, with the tasks it is due for.
export function closeLines({ tasks, tool, used, said }) {
  const lines = tasks.filter((t) => t.validate).map((t) => validatorLine(t, tool)).filter((l) => !said.includes(l));
  for (const [skill, what] of Object.entries(SKILLS)) {
    const ids = [...new Set(tasks.filter((t) => skill !== 'docs' || t.docs).map((t) => shellWord(t.id)))];
    const told = said.some((l) => l.slice(MARK.length).split(': ')[1] === skill);
    if (ids.length && !used.has(skill) && !told) lines.push(`${MARK}${ids.join(', ')}: ${skill}: ${what}`);
  }
  return [...new Set(lines)];
}
