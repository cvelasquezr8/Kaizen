# edit-collision

Asks before an `Edit`, `Write` or `NotebookEdit` touches a file that another open session changed in the last 30 minutes. It reads and writes small files, makes no model calls, changes no prompt and registers no tools, so it costs no tokens. Shell writes (`Bash`, `PowerShell`) are not watched.

## How it works

Each session that edits a file keeps one ledger at `~/.claude/mods-data/edit-collision/<sessionId>.json` with its title, folder, last heartbeat and the files it edited (path and time). A session that never edits leaves no file. A heartbeat every 60 seconds rewrites it and drops entries older than twice the window (it also restarts when the mod is reloaded in a session that already has a ledger, and that ledger is also rewritten at once); ending the session marks it `ended` with no files. A session whose process was killed never marks its ledger ended, so it stops counting 3 minutes after its last heartbeat. Each write goes to its own `<sessionId>.json.<n>.tmp` and is renamed over the ledger, so another session never reads half a file; a heartbeat write that finishes after the session ended is dropped. An edit is recorded at the moment it goes through, not when it was first attempted.

Before an edit, the other ledgers are read. Another session counts only when it is not `ended` and its heartbeat is at most 3 minutes old. If it edited the same file inside the window, you are asked:

- `Proceed`: the edit goes through. The same edit is not asked about again; a newer edit by that session is.
- `Move to a worktree`: only offered when the file is tracked by git. The edit is refused and the model is told to move this session's work into a git worktree.
- `Cancel` (or dismissing the question): the edit is refused and the model is told to stop and ask how to go on.
- Text typed under Other: the edit is refused and the model is told to follow your words.

With no screen to ask on (a `claude -p` run) the edit goes through. Paths are compared after turning backslashes into slashes, lowercasing drive paths and resolving relative paths against the session folder. Memory and mod data (`/.claude/projects/`, `/.claude/mods-data/`) are never watched. Any read or write error is skipped quietly.

The session title shown to the other session is the custom title, else the first prompt you typed (never a slash command), clipped to 80 characters. A call with no file path is ignored.

## Commands

- `/edit-collision` shows the state: on or off, the window, other open sessions with recent edits and their file counts, this session's recent files, and how many times it asked, you proceeded, chose a worktree or cancelled.
- `/edit-collision on` and `/edit-collision off` turn the check on and off. Off also stops recording edits. The setting is shared by every session.
- `/edit-collision window <minutes>` sets the window (a positive whole number; 30 by default).

## Install

Copy this folder to `~/.claude/skills/edit-collision/` and open a new chat.
