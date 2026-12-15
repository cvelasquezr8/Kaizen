# watchdog
Detects a stalled background worker from its transcript, without polling with the model. No dependencies; Node 20+.

```
node tools/watchdog/watchdog.mjs <transcript.jsonl> [--stall <seconds>=300] [--every <seconds>=60] [--wait <seconds>=60] [extra paths...]
```
- Active = the transcript, its heartbeat file, or any file under an extra path (file or folder, recursive), modified within the stall window. Add the task's output or log folders as extra paths so a long foreground command is not read as a stall.
- Heartbeat: any process may write the sibling `agent-<id>.heartbeat` (the transcript path with `.heartbeat` in place of `.jsonl`); its mtime counts as activity, like a transcript write. A missing heartbeat changes nothing.
- Exit `0`, silent: the sibling `<name>.meta.json` has `finished:true`, or the agent was deliberately stopped (also when either happens while the transcript has not appeared yet).
- Stop rule: a stop is recorded only in the parent transcript, `<root>/<session>.jsonl` for an agent transcript at `<root>/<session>/subagents/agent-<id>.jsonl`. An agent counts as stopped when its latest event in the parent transcript `<root>/<session>.jsonl` is a `TaskStop` call for its id confirmed by a `Successfully stopped task` result, or a `<task-notification>` for its id with `<status>killed</status>`.
- A result counts only when its `tool_use_id` is that TaskStop call; notifications count only on harness `queue-operation` enqueue lines, so quoted text never does.
- A later `SendMessage` to the id (a resume) or a later notification that is not killed ends the stop while the watchdog still runs; a watchdog that already exited is not restarted.
- The parent transcript is read incrementally (only the bytes added since the last check); a transcript path outside the `subagents` shape, or an unreadable parent, never counts as a stop.
- Exit `2`: `STALLED: no write in <n> s under <full transcript path>` plus the last two complete transcript lines (cut to 300 characters each) on stderr.
- Exit `4`: `MISSING <file>` when the transcript still does not exist after `--wait` seconds.
- Exit `1`: bad arguments.

Worker transcripts live at `~/.claude/projects/<cwd-slug>/<session-id>/subagents/agent-<id>.jsonl`. The `watchdog-auto-start` hook runs the same logic in-process (it imports `watch()` from this module), so by hand you only need this when the hook is not installed.

Test: `node --test tools/watchdog/watchdog.test.mjs`. `stopReader(agentFile)` is exported for tests.
