# watchdog-auto-start
PostToolUse hook on subagent launches. When the launch response says `status: async_launched`, it watches that agent's transcript in-process (`watch()` from `tools/watchdog`) and does nothing until the agent finishes or stalls. Any other launch exits 0 at once.

- Transcript: `<dirname(transcript_path)>/<session_id>/subagents/agent-<agentId>.jsonl`; the sibling `.meta.json` gets `finished:true` when the agent ends.
- Stall window 300 s, checked every 60 s.
- Finished: exit 0, silent.
- Stalled: exit 2 with `STALLED: no write in <n> s under <full transcript path>`, the last two transcript lines, `agent <agentId>`, and the instruction: do one status check; if it advanced, start the watchdog again as a background job (the exact `node ".../tools/watchdog/watchdog.mjs" "<transcript>"` command is printed); if not, stop the agent and relaunch it telling it to resume from files already written.
- Transcript missing after a 60 s wait and the agent not finished: exit 2 with `monitoring unavailable for agent <id>: <path> not found`, the same manual command, and "or do one status check". This is never called STALLED, because nothing is known about the agent.
- Bad input (including `null` or a JSON value that is not an object) or an unusable agent id: exit 0 with a message on stderr.
- Register it with `asyncRewake: true` and `timeout` 14400 so it runs in the background and wakes the model only on exit 2 (see `hooks/settings.snippet.json`).
- `KAIZEN_WATCHDOG_STALL`, `KAIZEN_WATCHDOG_EVERY` and `KAIZEN_WATCHDOG_WAIT` (seconds) override the defaults; for tests only.

Test: `node --test hooks/watchdog-auto-start/watchdog-auto-start.test.mjs`.
