# Watchdog
Read when: Watching a background worker
Core rule: CORE.md, Safety. Memory and quota: `method/runtime.md`.

## Watchdog
- Every background worker gets a watchdog the moment it starts. Never poll with the model: each poll rereads the whole context. (guidance)
- Watch the live transcript: `~/.claude/projects/<cwd-slug>/<session-id>/subagents/agent-<id>.jsonl`. `<cwd-slug>` is the working directory with the drive colon and every slash turned into a dash (a folder `work/app` on drive C gives `C--work-app`).
- Do not watch `tasks/<id>.output`: it stays at 0 bytes, so it always looks stalled.
- Confirm the file: `grep -c "<unique phrase of the brief>" <file>` must be 1 or more. The id shown by the tool is not the file name. (guidance)
- Once the watchdog auto-start hook is installed it starts the watchdog on every background launch; the manual steps below remain the fallback. Run the watchdog tool as a background job: transcript, check every 5 minutes, stalled after 300 seconds. Add the task's output folders as extra paths so a long foreground run is not read as a stall. (guidance)
- A separate chat session that runs a task gets the same watchdog on its own transcript, `~/.claude/projects/<cwd-slug>/<session-id>.jsonl`; confirm it with `grep -c` of a unique phrase of its brief. (guidance)
- Worker finished: stop the watchdog. (guidance)
- On STALLED: one status check first. If it advanced, relaunch only the watchdog. If not, cancel the worker and relaunch the task, telling it to resume from the files already written, with its own watchdog. (guidance)
- Known limits: a command that Claude Code moves to the background inside a subagent (after its timeout: 120 s by default for a command, about 180 s inside a subagent) is outside the watchdog's view while it runs; when the subagent finishes with such a command still without a completion notification, the watchdog exits 2 and lists it, but a command that ends normally after the subagent finished is still not read. A subagent marked finished can write to its transcript again later; the watchdog has already exited by then and does not watch that later work.
