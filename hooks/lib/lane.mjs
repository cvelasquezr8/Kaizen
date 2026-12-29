// The lane line of a session (`Kaizen: Answer`, `Kaizen: Change` or `Kaizen: Item`) and its two readers: of one text, for a
// caller that walks a transcript itself, and of a transcript file, for a guard that asks what the session has said and done.
import fs from 'node:fs';

export const LANE_LINE = /\bKaizen: (Answer|Change|Item)\b/g;

// The lane the last lane line of a text names, or null.
export const lastLane = (text) => (text.includes('Kaizen: ') ? [...text.matchAll(LANE_LINE)].pop()?.[1] ?? null : null);

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '');

// What the transcript of a session says:
//   lane   the last lane the assistant named, or null
//   first  the first message of the session, typed by the person or sent by the session that started this one, or null
//   calls  the tool calls made after that lane line (all of them when there is none) that already have their result
// The entry of a message can be written after the hook of its own tool call runs, so a caller judges by the calls that have
// their result and never by the last message alone. Entries that name another session, entries of a subagent and
// `api-request-blob` entries (a copy of what was sent to the model) are not read. It throws when the file cannot be read, or
// when `deadline` (a Date.now() value) passes before the end.
export function readSession(file, { session, deadline = Infinity } = {}) {
  let lane = null;
  let first = null;
  let calls = [];
  const open = new Map(); // tool_use id -> a call still waiting for its result
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (Date.now() > deadline) throw Object.assign(new Error('the transcript was not read in time'), { code: 'ETIME' });
    // only a tool call, its result or a lane line matters once the first message is known
    if (first !== null && !line.includes('"tool_') && !line.includes('Kaizen: ')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || entry.type === 'api-request-blob' || entry.isSidechain) continue;
    if (typeof entry.sessionId === 'string' && typeof session === 'string' && entry.sessionId !== session) continue;
    const content = entry.message?.content;
    if (first === null && entry.type === 'user' && !entry.isMeta && !entry.isCompactSummary) first = textOf(content) || null;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (item?.type === 'text' && entry.type === 'assistant' && typeof item.text === 'string') {
        const named = lastLane(item.text);
        if (named) { lane = named; calls = []; open.clear(); }
      } else if (item?.type === 'tool_use') open.set(item.id, item);
      else if (item?.type === 'tool_result' && open.has(item.tool_use_id)) {
        calls.push(open.get(item.tool_use_id));
        open.delete(item.tool_use_id);
      }
    }
  }
  return { lane, first, calls };
}
