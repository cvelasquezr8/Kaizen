# Runtime
Read when: Free-RAM checks, quota, handoff, Windows and macOS
Core rule: see CORE.md, Safety. This file holds the detail.
Background workers: `method/watchdog.md`.

## Memory checks
Heavy work: test suites, builds, type checks, browser QA runners, and every subagent launch.
1. Run the memcheck tool first (`--need <GB>`; default 6, enough for one large test run plus margin). See `catalog/tools.md`. Once the memcheck hook is installed it does this automatically before every subagent launch and heavy command, and heavy work then waits its turn in one machine-wide queue shared by every session and profile (arrival order unless session turns say otherwise, one suite per session, free memory enough after reserving what new jobs need, 20 s between admissions); a call not admitted within 540 s is denied with its queue position. Short memory is coordinated: the deny says when to run the `coordinador` skill, which orders and pauses sessions. The `memcheck-release` hook ends a command's lease when it finishes. See who holds and who waits with `node tools/memcheck/ramqueue.mjs --status`. The manual steps below remain the fallback.
2. OK: go on.
3. Low: if it lists orphan candidates (node, test, build processes whose parent died), the orchestrator may run `node tools/memcheck/memcheck.mjs --kill <pid>,<pid>` for those listed orphans only; the tool revalidates each against the last listing (dead parent, same name, same start time) and refuses the rest. CORE already authorizes killing orphans, so no owner question is needed for them. Then measure again.
4. Still low: do not start; follow the coordination line of the deny or LOW verdict. Never kill anything that is not a listed orphan (browser, containers, owner apps, a live worker) unless the owner says so. (guidance)
5. One test suite at a time. Worker checks and auditor checks run one after the other, never in parallel or in the background.
   - A full suite takes its turn by itself: start it and it waits. Start it in the background: its wait has no limit, a foreground call has one. Full means `node tools/suite/suite.mjs` with no `--only`. When a heavy call is denied for a suite, run the `--wait-suite` command of the denial in the background and repeat the call when it ends. Merge main before a full suite, because an older checkout does not know the turn. Light work goes on. (guidance)

## Quota
- Two usage windows exist: the 5-hour quota and the weekly quota.
- Read both from the app's usage card or the app's built-in usage tool (a desktop app built-in; the catalog does not touch it). If neither is available, ask the owner. If a window cannot be read, assume it is high and hand off. (in part)
- A CLI pane that cannot read its context size or usage is the exception: it works until the harness warns of the limit or the hub orders a stop.
- Check at every task close and before launching a worker. (not yet practiced)
- The hub or orchestrator session stops at 90% of the 5-hour quota or 96% of the weekly quota, if work is not finished: it launches no more workers on its own account and asks its running sub chats and subagents to stop at a safe point and report. CLI worker panes on another account follow `skills/hub-worker/lifecycle.md`, Stops. (in part)
- Record each worker or auditor launch with `node tools/metrics/metrics.mjs record <item> launch` (a relaunch names its `event`) and each quota reading with its read time (`unknown` when it cannot be read, never a guess); `metrics.mjs runs` checks the retry and escalation limits of the reaction table (`reactions` in `tools/metrics/config.json`). After a quota death, one new attempt only on the owner's request (`event=quota-death owner=yes`). (not yet practiced)
- In a session where no status line runs (the desktop app), the hub also records each quota reading of its own account, beside the ledger row, with `node tools/usage/record.mjs set --home <config folder>` and the windows the app gives it (the weekly figure is the one for all models; arguments in `tools/usage/README.md`), so a program that shows the limits reads a current figure. (in part)

## Handoff
Write one when the owner announces a session change, or when the session reaches the context limit. A stop on the usage limits (see above) also needs one. The hub (`method/execution.md`) coordinates every task, so its context must stay small. (in part)
Context limit: 600k tokens, an absolute count, for every session, hub and task alike. A probe on the worker model showed no quality difference up to about 280k and no clear cost difference; nothing above that was probed; the limit is the owner's choice (`lessons/2026-12-26-context-limit-cost.md`). (in part)
- Item work runs one session per task: at a task close, at the context limit on a long task, or when usage limits pause the work, the `task-rollover` skill writes the handoff, archives the session into the item and starts the next one. (not yet practiced)
- In a session with an item the close hook asks, past the context limit or at a usage stop, for a handoff written since then, and after any handoff for the archive of the session, with the command that needs no export (`session-archive.mjs --session`). Today both only record: nothing is printed (`hooks/task-close-check/README.md`, Session rules).
- A request unrelated to the session's work goes to a new or cleared session, so nothing of the old one is carried along; a quick question or a few tool calls stay. (guidance)
- File content: goal, current state, decisions and rules agreed, tasks done, in progress and pending (each with its exact resume point), blockers, next steps, key paths, suggested skills (the skills the next agent calls with the Skill tool). (in part)
- File location: the item folder for an Item; otherwise the OS temp folder (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows). Never inside the project worktree.
- Do not copy what other artifacts hold (specs, plans, issues, commits, diffs): reference them by path or URL. (guidance)
- Redact secrets and personal data (API keys, passwords, personally identifiable information) from the file.
- Save the same summary to memory. Point the item's resume note at the file. (guidance)
- Do not leave a worker half-way: wait for it to close or record it. (guidance)
- Give the owner the exact prompt to paste in the new session, for example: `Resume <item>: read <handoff file> and the feature document, then continue with <task>.` (guidance)
- Only the orchestrator chat writes handoffs, not workers.

## Scratch ledger
- Record every temp folder, scratch worktree or background process that may outlive the session with `node tools/scratch-ledger/scratch-ledger.mjs add`. (guidance)
- Run `node tools/scratch-ledger/scratch-ledger.mjs sweep` (a dry run) before `--apply`; the sweep never touches what a live session recorded. (guidance)
- An item worktree lives outside the temp folder, so it can never be recorded or swept.

## Windows and macOS
- Git Bash on Windows rewrites arguments that look like Unix paths. Set `MSYS_NO_PATHCONV=1` before commands that take Windows-style flags (for example `/c`). (guidance)
- Paths: use forward slashes or `~`. `/tmp` in Git Bash is not the Windows temp folder. (guidance)
- `sed -i` strips CRLF on Windows files. Edit with the editor tool, or a script that keeps line endings. (in part)
- Inside double-quoted shell text, backticks run commands. Use single quotes. (guidance)
- A background `codex exec` needs stdin closed (`< /dev/null`) or it waits forever. (guidance)
- On macOS, set shell variables in the shell profile; there is no user registry. (guidance)

## Sandbox
- Optional: Claude Code's shell sandbox, on macOS, Linux and WSL2. It is not available on native Windows: use WSL2 there.
- Turn it on only with `sandbox.enabled` and `sandbox.failIfUnavailable` both `true`: Claude Code then exits at startup when the sandbox cannot start; without the second, commands run unsandboxed. Linux and WSL2 need `bubblewrap` and `socat` first.
- It replaces no guard: it limits shell commands, not file tools, MCP servers or hooks.
