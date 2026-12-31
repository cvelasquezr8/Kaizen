# item-context
UserPromptSubmit hook. When the prompt names a work item (its 3-digit id such as `001`, matched on digit boundaries, or its name as a whole phrase, case-insensitive), it injects a small summary of that item as `additionalContext`. Advisory: it never blocks a prompt.

## Setup
Set `KAIZEN_ITEMS_ROOT` to the absolute path of the folder that holds your items, in the `env` block of `settings.json`:

```json
"env": { "KAIZEN_ITEMS_ROOT": "<absolute items folder>" }
```

With the variable unset or empty, or the path missing or not a folder, the hook exits 0 with no output.

## Layout
Items are the direct child folders of the root named `NNN - Name` (three digits, space, dash, space, name). Other folders (`items-resolved/`, `_owner/`, `_tools/`) never match, and neither does anything below them.

```
<KAIZEN_ITEMS_ROOT>/
  001 - Name/
    00-README.md          section "## Estado actual", "## Current state" or "## Resume"
    handoffs/HUB-*.md     the latest by name
    odd/tasks/*.md        the file with most `- **L<n>` log lines
```

## Matching
- The id matches on digit boundaries: `001` matches "item 001" but not "1001" or "0012".
- The name matches as a whole phrase: it must not be preceded or followed by a letter or digit. An item `002 - API` matches "the API item" and "api," but not "recapitalize".
- Harness blocks are ignored: text inside `<system-reminder>`, `<side-sessions-event>`, `<cross-session-message>`, `<task-notification>`, `<teammate-message>`, `<ci-monitor-event>` and `<local-command-stdout>` (tags and attributes included) never names an item. Each block is replaced by one NUL character, so the text around it never joins into an id or a name. An opening tag with no closing tag hides the rest of the prompt. A valid `Kaizen task: <id> <task>` line outside the blocks, for an existing item, makes that item the only one the prompt names (the first marker line that names an existing item).

## What it injects
At most 8000 characters per item, and every cut is at most its cap, the `…[truncated]` marker included:
- a `Source of truth: <KAIZEN_ITEMS_ROOT>/<item folder>` line (forward slashes);
- the latest `handoffs/HUB-*.md` (cut at 4000);
- the state section of `00-README.md` (cut at 2000);
- the last 5 `- **L<n>` log lines of the task file with most of them (each cut at 600);
- a footer pointing to `mem_search "<id>"`, `TODO.md` and the task file.

## Once per session
Each item is injected once per session. State: `<tmpdir>/claude-item-context/<session_id>.json` (item id to sha256 of the text). When the content changed since, the item is injected again prefixed with `(updated since last injection)`. Each time the state is written, state files of other sessions that are older than 7 days are deleted (best effort). The path of the file comes from `hooks/lib/session-items.mjs`; `commit-guard` reads the item ids in it through the same module (rule `title-approval`).

## Session capture
The first time a session names an item, the hook appends `session id=<session_id>` to `<item folder>/metrics/ledger.jsonl` (through `tools/metrics/ledger.mjs`, so the ledger lock applies). An already recorded session is found by a read without the lock, so it never waits for a writer. A `metrics/` folder or ledger that resolves outside the item folder is never written. It runs before the unchanged-context skip, so a repeat prompt finds the row and writes nothing. No `session_id`, or no matching item folder: nothing is written. A failed write (unwritable ledger, lock timeout, missing tools folder) prints one `item-context: session capture failed: <reason>` line on stderr; the context is still injected and the exit code stays 0.

A prompt that names the item and holds a line `Kaizen task: <item id> <task>` (the item's own 3-digit id; task made of letters, digits, `.`, `_` or `-`, starting with a letter or digit) also appends `tag agent=<session_id> task=<task> round=1`, once per session, so metrics count that session's main thread toward the task. A malformed line, another item's id or a missing `session_id` records nothing; a failed write prints one `item-context: task capture failed: <reason>` line and never blocks.

A prompt with at least one well-formed marker line skips the match by id or name: the first marker whose id is an active item folder is the only item that gets context, a session row and the tag, and when no marker names an active item folder no item gets any. A well-formed marker with a wrong id therefore hides the context of the other items the prompt names; a malformed marker line is not a marker and the match by id or name applies as usual.

## Safety limits
- Containment: before it reads a file or lists a folder of an item, the hook resolves the real path (symlinks and junctions followed). Anything that resolves outside the real items root is skipped with `item-context: skipped <path>: outside the items root`.
- Size: a hub, README or task file larger than 5 MB is skipped with `item-context: skipped <path>: larger than 5 MB`.
- Read errors: a missing file or folder is normal and silent. Any other error (`EISDIR`, `ENOTDIR`, `EACCES`) writes `item-context: cannot read <path>: <code>` and skips only that part; the other parts and the other items still inject.
- Paths in these messages are relative to the items root, with forward slashes.

## Failure
Any other error (bad input, an unexpected exception) writes one line on stderr and exits 0.

Register it with `hooks/settings.snippet.json`. Test: `node --test hooks/item-context/item-context.test.mjs`.
