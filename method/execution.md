# Execution
Read when: Roles and models, TDD, code details (lint, CRLF exceptions, comments), relaying a blocking choice
Core rule: see CORE.md, Who decides and Code. This file adds only what CORE.md does not say.
Worker brief: `method/worker-brief.md`.

## Roles and models
| Role | Model | Does | Never |
| --- | --- | --- | --- |
| Owner | person | product and business decisions | - |
| Orchestrator | latest Opus | plans each task with validators, briefs workers, answers every worker question, checks diffs, owns git, decides on findings | writes code or tests |
| Worker | Sonnet, high effort (`worker`) | code, tests, fixes, focused checks for one bounded task | decide, commit, stage, push, delegate |
| Test-writer | Sonnet, high effort, a different worker | hidden judge tests from the specs, before the worker starts (`method/hidden-judge.md`) | touch product code |
| Auditors | any model that did not author the work | `method/judges.md` | audit own work |

- A worker with a design doubt, a spec conflict or a plan defect stops and sends the exact question, with options, to the orchestrator. Kill only processes you started, by PID; never by name or as a tree.
- After an auditor asks for corrections, the worker reports the full finding (check, evidence, `file:line`, suggested fix) and waits for the exact instruction.
- `maxTurns` in the agent file caps one run (`worker` 300, `validator` 150). A capped run stops marked partial. A capped worker is relayed with its handoff block (`executing-plans`, Turn-capped worker): never restart it from zero or finish it on the main thread. A capped validator is rerun.
- Recorded only, today: a tagged launch with no task row, no packet (an auditor) or no challenge record (a risk that cannot be undone); a main-thread edit with no `Change` or `Item` lane line, or of code in an Item.
- Hub and task chats: one orchestrator chat (the hub) per item. Each task runs in its own session titled `<item id> · <task id> · <short task name>` (`task-rollover` skill), in task order. In a hub mode the hub title starts with `🧠 ` and a worker sub chat title with `🤖 ` (`task-rollover` skill, Names). A task blocked on an owner decision moves to the question state; the hub goes on with independent tasks. No task is done until the hub confirms it. One topic per session: the hub keeps its item; another topic or a long task gets its own session.

## Test-first
Skill: `tdd` (published in skills/tdd). This section is the rule it implements.
- Runnable deterministic test and clear expected result: RED first (observe the failure), then GREEN with the minimum change, then refactor while green.
- One RED test per requested rule. Assert every observable effect: output, exit code, persisted data, and that rejected input changes nothing. Go through the public interface. Cover the cases the rule names (examples, boundaries, errors).
- One test per existing behavior the change touches (it shares the code you changed). Add no other cases.
- Differential check when shared code changed and a sibling command the request never named uses it: run that command with the new input on a copy of the base commit (temp folder, never committed) and on the change; compare stdout, stderr and exit code. An unrequested difference is a regression: fix it, pin it with a test.
- A new or changed command, option or message updates its help text and docs.
- Scratch lives in a system temp folder, never in the repo; if it must, use an ignored path and remove it.
- Exception (passive docs, no runner, no meaningful RED): say which, then run proportionate checks. Never claim RED or GREEN that was not observed.

## Code rules
CORE.md, Code, is the base. Also:
- Run the linter on the changed files; report old warnings, do not fix them unasked.
- After editing, check `git diff --stat` and revert formatting noise.
- Comments state the problem, the solution, what was seen, and why a choice was made. No ids or names (`method/safety.md`, Internal ids).
- `sed -i` strips CRLF (`method/runtime.md`); use the edit tool.

## Commits
- Who commits, when, branch and size: `method/safety.md`, Branches and commits.
- Record the commit that holds each task in its Detail cell.

## Metrics rows
Command: `node tools/metrics/metrics.mjs record <item-dir> <kind> key=value ...` (fields: `tools/metrics/README.md`).
- Record a `session` row with each session id of the item (the transcript file name without `.jsonl`, `method/watchdog.md`) when the item starts and when a new session joins; record a `tag` row for an agent that ran without a tag.
- Record an `audit` row per auditor (`auditor=validator|codex|verifier|recheck`, agents in `tools/metrics/README.md`; a Codex fallback run as a validator agent is `validator`; the merged row is `verifier`; a panel round gets one `panel` row, `skills/requesting-code-review` step 2) once, after the verifier's verdict, with `found_confirmed` (append-only); record a `codex` row after each Codex audit with its saved log (`> <log> 2>&1`).
- Record a `correction` row when a correction batch starts, and a `tdd` row after the worker reports RED and GREEN.
- At approval record a `task` row per task: `metrics estimate <plan> --record <item> --task <id> --type <type> --row <Tn> --base <baseline sha> --risk <flag> --quote "<owner words>"`. `--quote` records the plan approval with `approve-work` (`--repo <dir>` when the commits are not made in the current folder); leave it out for a plan that commits to no repository. That line also writes the record beside the plan and asks `method/planning.md`, Before approval (with `--mode`); `approve-work list --records <plan>` says whether it still fits. Types: guard/hook, tool, doc/method, migration, product feature, bugfix, other.
- Before a task closes it needs five rows: `task` with the estimate in minutes, `audit`, `lesson`, `measure`, and `codex` when Codex audited.
- The orchestrator records an `owner-correction` row (`task`, `note`) when the owner corrects something in the task, with or without the fixed word `corrección` that the Stop hook asks for, and for every new rule of the owner, also one saved in memory, with the task it came from.
- Run `metrics measure` after the task's audit rows are in the ledger and its board row says `done`. Measure again after any later audit, correction or owner-correction row.
- Without `metrics/close-gate.json`, the hook writes the `close` row only for a board row dated today.
- At a close, record the audit rows and the lesson row, mark the row `done`, then measure.
- On an item with `metrics/close-gate.json` the hook writes the audit and `close` rows itself: end the turn once after marking the row `done`, then measure. There, for a task dated on or after its `since`, do not record a `close` row by hand, also not for an earlier day.
- Record an `escaped` row when a defect is found after its task closed.

## Hub and worker session
Only on the owner's order: `/hub-worker`, `/hub-paralelo` or `/hub-orquestador` (`skills/hub-worker/lifecycle.md`). Hub Opus, workers Sonnet: they take every decision from the hub, never commit, stop at their quota with a handoff file.

## Skills precedence
- (guidance) Map an installed skill's steps onto these roles and its status words onto the worker statuses: its "implementer" is the worker, its "reviewer" an auditor, its "controller" the orchestrator.
- A skill's reviewer never replaces the risk tier audits (`method/judges.md`). Plans live in the feature document.
- A verifier's probes are test requirements; the worker writes the test code.

## Blocking choices
- (guidance) Relay a worker's or tool's blocking choice to the owner as a whole: why input is needed, every group header and question in order, every option label and description, the selection mode and the allowed answer syntax. Never summarize, reorder, merge or pick one.
- Then stop: do no work that depends on the choice until a valid answer arrives.
- Accept only an answer inside the choice's allowed set. On an invalid answer, present the whole choice again and wait.
- Decision queue kinds: skill `decision-challenge`.
