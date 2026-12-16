// Shared by the item-context hook and the week report, so both read a brief marker line the same way.

// Harness blocks quote other items (child reports, peer messages). Same list as skills/item-tasks/hooks/parse.ts.
// Each block becomes one NUL so the text around it never joins into an id, a name or a line start; an unclosed
// opening tag drops the rest of the prompt (fail closed).
const BLOCK_TAGS = ['system-reminder', 'side-sessions-event', 'cross-session-message', 'task-notification', 'teammate-message', 'ci-monitor-event', 'local-command-stdout'];
export function stripBlocks(text) {
  const open = new RegExp(`<(${BLOCK_TAGS.join('|')})(?=[\\s>])`, 'g');
  let out = '';
  let last = 0;
  for (let m; (m = open.exec(text)); ) {
    out += text.slice(last, m.index);
    const end = text.indexOf(`</${m[1]}>`, m.index);
    if (end < 0) return out + '\0';
    out += '\0';
    last = open.lastIndex = end + m[1].length + 3;
  }
  return out + text.slice(last);
}

// The 3-digit item ids of the valid `Kaizen task: <id> <task>` lines of an already stripped text, in order.
export const markerIds = (clean) => [...clean.matchAll(/^Kaizen task: (\d{3}) [A-Za-z0-9][A-Za-z0-9._-]*[ \t]*\r?$/gm)].map((m) => m[1]);
