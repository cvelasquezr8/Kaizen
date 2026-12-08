# task-close-check
Stop hook. Silent unless a task was closed without its two audit reports or without a memory save.

- Reads the transcript and collects every `STATUS.md` the session edited (Edit, Write or MultiEdit). None: exit 0, silent. Malformed transcript lines are skipped and reported on one stderr line; they never block.
- Only rows edited to `done` in this session are checked: the rows come from the text those edits wrote (Edit `new_string`, each MultiEdit `edits[].new_string`, Write `content`), widened to whole lines of the current file when that text occurs there exactly once (a bare `done` that occurs in several rows is used as written, never widened). An old `done` row that was not touched is never reported.
- Columns come from the first table with Task and State columns: a header row plus a delimiter row (`---`, optional colons), outer pipes optional, fenced code blocks ignored. The current row of an id is read only from the data rows of that table (the lines after its delimiter row until the first blank or pipe-less line); rows of fenced examples or other tables never count.
- Task id = the first word of the Task cell that is letters then digits (`T1`, `AT11`, `T21d-a`), ignoring punctuation and emoji around it. A row with no such word is skipped.
- Each such row needs `audits/<id>-validator.md` and `audits/<id>-codex.md` next to that `STATUS.md`. A row whose Validator cell contains `audit: n/a` is exempt; the marker is read from the current row, not from the text the edit wrote. If an id appears in more than one row, it counts when any of its rows is `done` and is exempt only when every `done` row with that id has `audit: n/a`; one stderr line (`task-close-check: <file>: task <id> appears in <n> rows`) reports the duplicate and never causes exit 2 by itself.
- It also needs a memory save after the last `STATUS.md` edit, even when every counted row is exempt: an `mcp__engram__mem_save` call, or, when Engram is missing, a Bash call that runs `tools/memory-fallback/memory-fallback.mjs` with the `save` subcommand as a separate word (`search` and `get` do not count). A `STATUS.md` that cannot be read (for example deleted) is skipped with one stderr line and never causes exit 2 by itself.
- Any gap: exit 2 with one gap per stderr line (file, task id, missing file) and a last line saying what to do. The agent keeps working. No gap: exit 0, no output.
- `stop_hook_active` true: exit 0, so it nudges once and never loops.
- Bad hook input (including `null` or a JSON value that is not an object) or an unreadable transcript: exit 0 with a message on stderr.

Test: `node --test hooks/task-close-check/task-close-check.test.mjs`.
