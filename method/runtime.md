# Runtime
Read when: Free-RAM checks, watchdog, quota, handoff, Windows and macOS
Core rule: see CORE.md, Safety. This file holds the detail.

## Memory checks
Heavy work: test suites, builds, type checks, browser QA runners, and every subagent launch.
1. Run the memcheck tool first (`--need <GB>`; default 6, enough for one large test run plus margin). See `catalog/tools.md`. Once the memcheck hook is installed it does this automatically before every subagent launch and heavy command, and heavy work then waits its turn in one machine-wide queue shared by every session and profile (arrival order unless session turns say otherwise, one suite per session, free memory enough after reserving what new jobs need, 20 s between admissions); a call not admitted within 540 s is denied with its queue position. Short memory is coordinated: the deny says when to run the `coordinador` skill, which orders and pauses sessions. The `memcheck-release` hook ends a command's lease when it finishes. See who holds and who waits with `node tools/memcheck/ramqueue.mjs --status`. The manual steps below remain the fallback.
2. OK: go on.
3. Low: if it lists orphan candidates (node, test, build processes whose parent died), the orchestrator may run `node tools/memcheck/memcheck.mjs --kill <pid>,<pid>` for those listed orphans only; the tool revalidates each against the last listing (dead parent, same name, same start time) and refuses the rest. CORE already authorizes killing orphans, so no owner question is needed for them. Then measure again.
4. Still low: do not start; follow the coordination line of the deny or LOW verdict. Never kill anything that is not a listed orphan (browser, containers, owner apps, a live worker) unless the owner says so.
5. One test suite at a time. Worker checks and auditor checks run one after the other, never in parallel or in the background.

## Watchdog
- Every background worker gets a watchdog the moment it starts. Never poll with the model: each poll rereads the whole context.
- Watch the live transcript: `~/.claude/projects/<cwd-slug>/<session-id>/subagents/agent-<id>.jsonl`. `<cwd-slug>` is the working directory with the drive colon and every slash turned into a dash (a folder `work/app` on drive C gives `C--work-app`).
- Do not watch `tasks/<id>.output`: it stays at 0 bytes, so it always looks stalled.
- Confirm the file: `grep -c "<unique phrase of the brief>" <file>` must be 1 or more. The id shown by the tool is not the file name.
- Once the watchdog auto-start hook is installed it starts the watchdog on every background launch; the manual steps below remain the fallback. Run the watchdog tool as a background job: transcript, check every 5 minutes, stalled after 300 seconds. Add the task's output folders as extra paths so a long foreground run is not read as a stall.
- A separate chat session that runs a task gets the same watchdog on its own transcript, `~/.claude/projects/<cwd-slug>/<session-id>.jsonl`; confirm it with `grep -c` of a unique phrase of its brief.
- Worker finished: stop the watchdog.
- On STALLED: one status check first. If it advanced, relaunch only the watchdog. If not, cancel the worker and relaunch the task, telling it to resume from the files already written, with its own watchdog.
- Known limits: a command that Claude Code moves to the background inside a subagent (after its timeout: 120 s by default for a command, about 180 s inside a subagent) is outside the watchdog's view while it runs; when the subagent finishes with such a command still without a completion notification, the watchdog exits 2 and lists it, but a command that ends normally after the subagent finished is still not read. A subagent marked finished can write to its transcript again later; the watchdog has already exited by then and does not watch that later work.

## Quota
- Two usage windows exist: the 5-hour quota and the weekly quota.
- Read both from the app's usage card or the app's built-in usage tool (a desktop app built-in; the catalog does not touch it). If neither is available, ask the owner. If a window cannot be read, assume it is high and hand off.
- Check at every task close and before launching a worker.
- The hub or orchestrator session stops at 90% of the 5-hour quota or 96% of the weekly quota, if work is not finished: it launches no more workers on its own account and asks its running sub chats and subagents to stop at a safe point and report. CLI worker panes on another account follow `skills/hub-worker/lifecycle.md`, Stops.
- Record each worker or auditor launch with `node tools/metrics/metrics.mjs record <item> launch` (a relaunch names its `event`) and each quota reading with its read time (`unknown` when it cannot be read, never a guess); `metrics.mjs runs` checks the retry and escalation limits of the reaction table (`reactions` in `tools/metrics/config.json`). After a quota death, one new attempt only on the owner's request (`event=quota-death owner=yes`). (not yet practiced)

## Handoff
Write one when the owner announces a session change, or when the context reaches about 60% of the window, capped at 600k tokens. A stop on the usage limits (see above) also needs one. The hub (`method/execution.md`) hands off earlier, at about 40% of the window: it coordinates every task, so its context must stay small.
- Item work runs one session per task: at a task close, at about 40% of the window on a long task, or when usage limits pause the work, the `task-rollover` skill writes the handoff, archives the session into the item and starts the next one.
- File content: goal, current state, decisions and rules agreed, tasks done, in progress and pending (each with its exact resume point), blockers, next steps, key paths, suggested skills (the skills the next agent calls with the Skill tool).
- File location: the item folder for an Item; otherwise the OS temp folder (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows). Never inside the project worktree.
- Do not copy what other artifacts hold (specs, plans, issues, commits, diffs): reference them by path or URL.
- Redact secrets and personal data (API keys, passwords, personally identifiable information) from the file.
- Save the same summary to memory. Point the item's resume note at the file.
- Do not leave a worker half-way: wait for it to close or record it.
- Give the owner the exact prompt to paste in the new session, for example: `Resume <item>: read <handoff file> and the feature document, then continue with <task>.`
- Only the orchestrator chat writes handoffs, not workers.

## Scratch ledger
- Record every temp folder, scratch worktree or background process that may outlive the session with `node tools/scratch-ledger/scratch-ledger.mjs add`.
- Run `node tools/scratch-ledger/scratch-ledger.mjs sweep` (a dry run) before `--apply`; the sweep never touches what a live session recorded.
- An item worktree lives outside the temp folder, so it can never be recorded or swept.

## Windows and macOS
- Git Bash on Windows rewrites arguments that look like Unix paths. Set `MSYS_NO_PATHCONV=1` before commands that take Windows-style flags (for example `/c`).
- Paths: use forward slashes or `~`. `/tmp` in Git Bash is not the Windows temp folder.
- `sed -i` strips CRLF on Windows files. Edit with the editor tool, or a script that keeps line endings.
- Inside double-quoted shell text, backticks run commands. Use single quotes.
- A background `codex exec` needs stdin closed (`< /dev/null`) or it waits forever.
- On macOS, set shell variables in the shell profile; there is no user registry.

## Sandbox
- Optional: Claude Code's shell sandbox, on macOS, Linux and WSL2. It is not available on native Windows: use WSL2 there.
- Turn it on only with `sandbox.enabled` and `sandbox.failIfUnavailable` both `true`: Claude Code then exits at startup when the sandbox cannot start; without the second, commands run unsandboxed. Linux and WSL2 need `bubblewrap` and `socat` first.
- It replaces no guard: it limits shell commands, not file tools, MCP servers or hooks.
