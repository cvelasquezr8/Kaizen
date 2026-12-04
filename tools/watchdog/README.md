# watchdog
Detects a stalled background worker from its transcript, without polling with the model. No dependencies; Node 20+.

```
node tools/watchdog/watchdog.mjs <transcript.jsonl> [--stall <seconds>=300] [--every <seconds>=60] [--wait <seconds>=60] [extra paths...]
```
- Active = the transcript, or any file under an extra path (file or folder, recursive), modified within the stall window. Add the task's output or log folders as extra paths so a long foreground command is not read as a stall.
- Exit `0`, silent: the sibling `<name>.meta.json` has `finished:true` (also when that happens while the transcript has not appeared yet).
- Exit `2`: `STALLED: no write in <n> s under <full transcript path>` plus the last two complete transcript lines (cut to 300 characters each) on stderr.
- Exit `4`: `MISSING <file>` when the transcript still does not exist after `--wait` seconds.
- Exit `1`: bad arguments.

Worker transcripts live at `~/.claude/projects/<cwd-slug>/<session-id>/subagents/agent-<id>.jsonl`. The `watchdog-auto-start` hook runs the same logic in-process (it imports `watch()` from this module), so by hand you only need this when the hook is not installed.

Test: `node --test tools/watchdog/watchdog.test.mjs`.
