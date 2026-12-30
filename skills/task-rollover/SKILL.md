---
name: task-rollover
description: "One session per task. When an Item task closes and a next task exists, a long task nears the context limit, on a quota pause, or when the owner announces a session change: hand off, archive this session into the item and continue in a new session named after the task, unasked. Desktop app for the session steps; in the CLI write the handoff and give the owner the prompt."
---

The work of an Item moves through sessions, one task each: task done, session archived in the item, new session with the next task's name, same item until it ends. Nobody has to ask for it. Method: `method/runtime.md`, Handoff.

## When
- A task of the Item is closed (its "Done means" ran, board and log updated, memory saved) and the board has a next task.
- A long task reaches the context limit (`method/runtime.md`, Handoff): roll over to a fresh session on the same task.
- Quota pause: 90% of the 5-hour quota or 96% of the weekly quota with work left (see Quota pause below); a CLI pane follows `skills/hub-worker/lifecycle.md`, Stops.
- The owner announces a session change.

Several tiny tasks (a handful of tool calls each, same files) may share one session; the handoff names every task the session covered. A hub that runs one sub-session per task does these steps for each sub-session it closes.

## Names
- Session title: `<item id> · <task id> · <short task name>`. `<task id>` is the board row id; when the item's tasks are numbered T1..Tn write `T<n>/<total>` (`004 · T3/7 · Export API`), otherwise the id as is (`012 · B2 · Risk tiers`). No state suffix: the board holds the state.
- Role marker: in a hub mode the title starts with exactly one role marker and one space: `🧠 ` for the hub session, `🤖 ` for a worker sub chat (`🤖 004 · T3/7 · Export API`). A session that never ran in a hub mode has no marker. A sub chat title with its marker stays under 60 characters, the `start_session` limit: shorten the short task name, never the ids.
- Handoff file: `<item>/handoffs/<task>-to-<next task>.md` (`T3-to-T4.md`); a mid-task rollover writes `<task>-to-<task>.md`, and a second one the same day adds `-2`.

## Steps, in this order
1. Task finished: close it (board row, log line, memory save, local commits of the work). Mid-task rollover or quota pause: do not close it; commit the work so far, log the exact resume point and leave the row's state as it is.
2. Write the handoff into the file named above (`method/runtime.md`, Handoff): goal, state, decisions, each task's exact resume point, blockers, next steps, key paths, suggested skills, and the brief for the next session.
3. Export this session: `export_transcript` with `session_id` `"self"` (a hub exporting a sub-session passes that session's id). It returns the zip path. With no `export_transcript`, skip this step.
4. Archive the transcript into the item and, in the same command line, commit it (step 5). Run steps 4 and 5 as one chain, archive `&&` commit, never `;`:
   `node "$KAIZEN_ROOT/tools/session-archive/session-archive.mjs" <zip> <item-dir> --slug <slug> --title "<session title>" --id <session id> --what "<what it did>" --outputs "<commits, files>" && git -C <items repo> add -- <archived folder> <INDEX.md> <handoff> && git -C <items repo> commit -m "<message>" -- <archived folder> <INDEX.md> <handoff>`
   The tool unzips into a staging folder outside the item, redacts secrets, gmail addresses, `agent_id=` and `access_code=` values there, verifies nothing secret-shaped is left, copies the clean tree into `<item>/archived-sessions/<date>-<slug>/` and appends the `archived-sessions/INDEX.md` row. It retries a briefly locked file. A binary file is copied unread, with one `skipped binary: <path>` line: open each one, and while one holds a secret or cannot be checked, tell the owner and keep the commit from being pushed. `<slug>` is lowercase letters, digits and `-` only, starting with a letter or digit (`^[a-z0-9][a-z0-9-]*$`): the task id and a short name, lowercased, `/` and spaces turned into `-` (`t3-7-export-api`); a second archive of the same task on the same day adds `-2`. On a non-zero exit commit nothing: read the one error line, remove by hand any folder named after `LEFTOVER`, then rerun the whole chain. An error that names `.index.lock` means another archive is running or a stale lock was left: remove that folder by hand only when no archive is running, then rerun the whole chain.
   With no `export_transcript`, the archive reads the transcript of the session itself, with its subagents, from the running profile: give `--session <session id>` in place of `<zip>` and of `--id <session id>`, chained the same way. The id of this session is the value of `CLAUDE_CODE_SESSION_ID`. When the close hook gave the archive command, it is this step: archive once.
   `node "$KAIZEN_ROOT/tools/session-archive/session-archive.mjs" --session <session id> <item-dir> --slug <slug> --title "<session title>" --what "<what it did>" --outputs "<commits, files>"`
5. The commit is local, in the items repo: the archived folder, INDEX.md and the handoff (never push), named after `--` so that what another session staged stays out. It is the second half of the chain in step 4, so it never runs after a failed archive.
6. Start the next session: `start_session`, context `fresh`, title per Names, and this brief, whose first line is the metrics marker:
   ```
   Kaizen task: <item id> <next task id>
   Resume item <item id>: read <handoff file>, the item's STATUS.md and the TODO.md Log, then do <next task id> <short task name>.
   ```
   The first line makes the `item-context` hook record a ledger `tag` row for the new session, so its main thread counts toward that task in `tools/metrics`.
7. Archive this session last: `archive_session` with `"self"` ends the conversation, so nothing may follow it. A hub archives the closed sub-session instead.

Archive only after the step 4 chain exited 0 (the archive and the commit both succeeded). If step 4, 5 or 6 fails, do not archive: keep the session, report the failure, and let the handoff be the resume point.

## Quota pause
When the quota stops work and the owner wants it to go on by itself when the quota returns:
1. Safe close: steps 1-5 above (commits, handoff, board, memory).
2. Get the reset time from the usage-limit message or `get_usage`. Unknown: the next full hour. Add 2 minutes. If that time is already past, do step 6 above instead.
3. Create a one-time desktop scheduled task: `create_scheduled_task` with `fireAt` (ISO 8601 with the local offset), `taskId` `resume-<item id>-<task id>-<yyyymmddhhmm>`, and a self-contained prompt: first `set_session_title` to the session title per Names, then the brief of step 6 (marker line first), with the workspace folder named in full.
4. Tell the owner: the app must be open and the PC awake at that time; if the app is closed it runs at the next launch. The handoff's prompt is the manual fallback.
5. Archive this session (step 7).

Never use cloud routines (the `schedule` skill, `RemoteTrigger`) or in-conversation timers (`ScheduleWakeup`, `CronCreate`, `/loop`, sleep loops): closing the conversation kills them.

## Without the desktop session tools
In the CLI (no `export_transcript`, `start_session`, `archive_session`): do steps 1-2, then steps 4-5 with the `--session` form of step 4 (the archive works there too), then give the owner the exact brief of step 6 to paste in a new session.
