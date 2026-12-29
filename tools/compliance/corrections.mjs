// The corrections of the owner that no ledger row records yet, for the close hook. Pure: data in, answers out; the hook reads
// the transcript and prints. A correction is a message the person typed that starts with the fixed word, and it stays open
// until a call made after it has printed the line the recorder writes for one owner-correction row.
import { shellWord } from './compliance.mjs';

// Spanish on purpose: it is the word the owner types. It is also read without its accent and in any letter case.
export const CORRECTION_WORD = 'corrección';
// The word, then optional spaces, then a mark or the end of the line: a word after it makes an ordinary sentence.
const CORRECTION = new RegExp(`^${CORRECTION_WORD.replace('ó', '[oó]')} *([:,.;!\\-–—]|\\r?\\n|$)`, 'i');
// Blocks the program puts before what was typed. Only a closed one is skipped; a pasted block closes with the id it opened with.
const LEADING_BLOCK = /^\s*(?:<system-reminder>[\s\S]*?<\/system-reminder>|<pasted_content id="([^"]*)">[\s\S]*?<\/pasted_content id="\1">)/;
const RECORDED = 'recorded owner-correction';
// A message typed while the agent works may be kept a second time as a message of its own, this close to the first.
const SAME_MESSAGE_MS = 120000;

export function stripLeadingBlocks(text) {
  let rest = text;
  while (LEADING_BLOCK.test(rest)) rest = rest.replace(LEADING_BLOCK, '');
  return rest.trimStart();
}

export const isCorrection = (text) => CORRECTION.test(text);

// The text of a message or of a tool result: a string, or the text blocks of a list.
const textOf = (content) => (typeof content === 'string' ? content
  : [content].flat().filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n'));

// The corrections among the typed messages, in order, one for a message found in both places of a transcript.
// messages: [{ at, queued, content, time }], at being the position in the transcript and queued the second place.
function corrections(messages) {
  const found = [];
  for (const { at, queued, content, time } of messages) {
    const text = stripLeadingBlocks(textOf(content)).trimEnd();
    if (!isCorrection(text)) continue;
    const first = found.find((c) => !c.twice && c.queued !== queued && c.text === text && Math.abs(time - c.time) < SAME_MESSAGE_MS);
    if (first) first.twice = true;
    else found.push({ at, queued, text, time });
  }
  return found;
}

// The corrections still open. results: [{ at, content }], the result of each shell call that did not fail, at being the
// position of the call. Each line of the recorder answers the oldest open correction made before its call, one for one.
export function openCorrections(messages, results) {
  const all = corrections(messages);
  const lines = results.flatMap(({ at, content }) => textOf(content).split('\n').filter((l) => l.trimEnd() === RECORDED).map(() => at));
  let answered = 0;
  for (const at of lines.sort((a, b) => a - b)) if (all[answered]?.at < at) answered++;
  return all.slice(answered);
}

const twoDigits = (n) => String(n).padStart(2, '0');
const clock = (time) => {
  const d = new Date(time);
  return Number.isNaN(d.getTime()) ? '??:??' : `${twoDigits(d.getHours())}:${twoDigits(d.getMinutes())}`;
};

// The gap of one open correction, with the command that records it. tool: absolute path of metrics.mjs. item: the folder of
// the only item of the session, or null. The words of the message are left out: the reader has them.
export function gapLine({ time }, { tool, item }) {
  const unsafe = [tool, item ?? ''].find((p) => shellWord(p) !== p);
  const command = unsafe === undefined
    ? `run node '${tool}' record '${item ?? '<item folder>'}' owner-correction task='<id>' 'note=<what was wrong and what is right>'`
    : `no command is printed, first fix the folder name in ${shellWord(unsafe)}, which holds a character a shell reads`;
  return `task-close-check: owner correction of ${clock(time)} not recorded: ${command}`;
}

export const GENERAL_LINE = "Use task='general' when it belongs to no task.";
