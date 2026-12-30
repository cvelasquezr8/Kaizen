# Hub modes: shared rules

Read by `/hub-worker`, `/hub-paralelo` and `/hub-orquestador`. Start a mode only when the owner orders a hub mode or names a worker session; a request for an ordinary worker subagent is not an order. Rules of the roles: `method/execution.md`, Hub and worker session. The four tables below are read by a test; change a row only with its test.

In every mode the hub (this Opus session) orchestrates, verifies, audits and commits. A worker, in a sub chat or a CLI pane, implements, never decides and never commits or pushes.

## Owner words
1. "Quisiera que esta manera de trabajar no sea extraña para nosotros, si te digo vas a trabajar con un worker, ya sepas como es la conunicacion como es el liderazgo ... me gustaria hacerlo parate del kaizen, ojo no siempre vamos a trabajar asi lo haremos cuando tengamos suficiente cuota o tokens yo te dare la orden"
2. "si la otra session se queda sin cuota nos quedamos hasta un 95% ... se parara en un punto seguro para que sepas hasta donde se quedo y puedas continuar desde ahi ... no que dependas del worker"
3. "aveces para ahorrar tokens solo quiero que orquestes y valides, pero cuando tengo ambos tokesn quiero que trabajes a la par"
4. "tu eres el hub, te debe de hacer caso a ti, el es el worker solo debe seguir tus ordenes"
5. "para la siguiente vez debemos de abrir CLI con bypass permission, con sonnet y en esfuerzo en high, anotalo no quiero estar aceptando cada cli que abramos"
6. "modo hub worker sera que tu eres el orquestador -> y que cada tarea se va a crear un sub chat para delegarla aqui mismo, modo hub en paralelo -> tu sigues siendo el orquestaodr -> vas a orquestar ambos tu cuenta y la otra cuenta del cli, vas abrir como terminales exteriores de la integracion como la imagen compartida, seran en sonnet modo de esfuerzzo high y tendran bypass permission todo esto lo hara por defecto siempre. modo hub orquestador -> tu sigues siendo el orquestador solo que para las tareas solo lo usaras a la cuenta del cli y no abrirar sub chat, osea usaras las terminales para terminar las tareas y tu revisaras y auditaras su progreso. cada vez que una tarea termina su labor, ya sea en un sub chat o un cli se verifica su cometido si la tarea se cunplio correctamente si es asi se cierra el sub chat o el cli luego si existe otra tarea en cola se abre otro sub chat u otro cli con la siguiente tarea"
7. "los cli que crees deben poder salir para yo poder ver lo que estan haciendo asi como la imagen que te habia pasado."

## Modes
| Mode | Triggers | Sub chats | CLI panes |
| --- | --- | --- | --- |
| hub worker | "modo hub", "modo hub worker", "trabajemos con worker", "delegá a un worker" | 3 | 0 |
| hub en paralelo | "modo hub en paralelo", "trabajemos a la par", "modo doble" | 3 | 4 |
| hub orquestador | "modo hub orquestador" | 0 | 4 |

- Sub chats and CLI panes are the most that may be live at once. hub worker is the default: a bare "modo hub" selects it.
- hub worker opens zero CLI panes; hub orquestador opens zero sub chats; hub en paralelo uses both.
- The owner switches mode any time; confirm the active mode in one line. The hub never changes mode on its own; at its stop it follows `## Stops` and tells the owner.

## Lifecycle
| Scenario | Actions |
| --- | --- |
| open | memcheck --need 7 -> check caps -> check stops -> open |
| memory low | queue |
| verify pass | audit -> commit -> close -> open next |
| verify fail 1 | correction -> recheck |
| verify fail 2 | correction -> recheck |
| verify fail 3 | handoff -> mark partial -> close -> tell owner -> open next |
| audit fail | no commit -> correction -> recheck |
| blocked replacement | skip -> open next independent |
| report missing | ask worker -> no acceptance -> no commit |
| report present | read file -> verify |
| message lost | read report file |
| memcheck error | open nothing -> tell owner |
| queue empty | open nothing |
| suite running | wait |
| files overlap | refuse |
| worktree assigned | refuse |
| task start | create worktree -> create branch -> open |

- `memcheck --need 7` is `node tools/memcheck/memcheck.mjs --need 7`: exit 0 opens, exit 2 (LOW) queues the task, exit 1 opens nothing. It keeps at least 6 GB free commit after the opening.
- A pane denied for memory reports to its hub, and the hub talks to the session coordinator (`coordinador` skill).
- Caps: at most 3 sub chats and 4 CLI panes live, and never more than the mode's own row of Modes. A full cap queues the task.
- The failure counter counts every failed check of a task, verify or audit, in order: `verify fail 1` is the first failed check, `verify fail 2` the second, `verify fail 3` the third and the task is partial. `audit fail` keeps its actions and adds to the same counter; the third failed check runs the `verify fail 3` row. The handoff file exists before the session closes, so a closed session never loses its resume point. No commit without a passed audit.
- `blocked replacement`: a queued task whose files overlap a live session waits and the next independent task opens. A replacement opens only after the old session is closed.
- `files overlap`: the hub compares the declared file sets of every live sub chat and pane, across worktrees and shared item files, and gives overlapping sets to one session only. A dead record on the same cwd does not block; a live, starting, failed or unreadable one does.
- `task start`: every task runs in its own worktree and local branch. A task with no repo files runs in the item folder (cwd is the item folder, no worktree). A worktree already assigned to a live task is refused.
- `suite running`: one test suite at a time across all sessions. While a full one waits or runs, a heavy call the memory hook stops for it is denied at once, not queued.
- A full suite takes its turn by itself: start it and it waits. Start it in the background: its wait has no limit, a foreground call has one. Full means `node tools/suite/suite.mjs` with no `--only`. When a heavy call is denied for a suite, run the `--wait-suite` command of the denial in the background and repeat the call when it ends. Merge main before a full suite, because an older checkout does not know the turn. Light work goes on.
- `report`: the worker writes `audits/<task>-worker-report.md` in the item folder and sends a short SendMessage as a notice. The file is the report: a lost message leaves it, no file means no acceptance and no commit.
- `correction`: a correction round continues in the session that did the work while that session is open. When it is already closed, the round starts at least 3 minutes after the close, in a new pane or in a worker subagent of the hub: the `edit-collision` check counts a closed pane as an open session until 3 minutes after its last heartbeat, in every session that edits the same files, and a session stopped on its `Collision` question does nothing until the owner answers.
- Validator in a pane brief: plain commands, one per line and each line run as its own call, with no `bash -c`, quotes, variables or `&&`. The pane guard refuses a command whose command word is quoted or computed, and a compound line that names git or gh next to a command outside its read-only list, so that validator never runs.
- Close of a task: sub chat, `archive_session` of that session; CLI pane, `node tools/hub/open-worker.mjs close --task <task>`; the launcher kills only the process it recorded, so never kill a pane process by hand.

## Stops
| Account | Stop | New tasks go to |
| --- | --- | --- |
| worker (CLI) | 95% | sub chats |
| hub | 90% 5h or 96% weekly | CLI panes |
| both at stop | - | none: handoff -> tell owner |

- The worker (CLI account) stops at the worker stop of the table above, in either window (5 hours or weekly), at a safe point (nothing half-edited, work logged, diff left for the hub), and writes the handoff file in the item folder with the exact resume point, then sends the hub a one-line notice. The trigger for `any, CLI at stop` is that notice or the handoff file in the item folder. The hub continues from that file, never from the worker's memory.
- The hub stops at the hub stop of the table above, unless the owner sets another number for that run. Check at every task close and before every opening.
- At the hub stop the hub opens no more sub chats and asks live sub chats to stop at a safe point and report (`method/runtime.md`, Quota). In hub en paralelo new eligible tasks still go to CLI panes and live CLI panes keep working until their own stop; the hub keeps only the work needed to audit, commit and hand off. In hub worker the single-target line below applies.
- At both stops nothing opens: the hub writes the handoff with each task's resume point and tells the owner.
- Routing and the cross-account rows of Stops apply only in hub en paralelo. In hub worker (sub chats only), the hub at its stop means open nothing -> handoff -> tell owner. In hub orquestador (CLI panes only), the worker at its stop means open nothing -> handoff -> tell owner.

## Routing
| Task kind | Goes to |
| --- | --- |
| heavy | CLI pane |
| short | sub chat |
| any, CLI at stop | sub chat |
| any, hub at stop | CLI pane |

- Heavy: a long edit-and-test task; short: a small, quick one. The hub decides the kind when it writes the brief.
- An account at its stop receives no new task.

## Roles and chain of command
- Hub (this session, Opus): plans, assigns, decides, answers every worker question, runs the Opus audits (validator, finding-verifier, review-validator) on the diffs, owns git, keeps the board.
- Worker (Sonnet, high effort): implements, never decides, reports to the hub. The worker is not the `worker` agent role; its own subagents follow the roles of `method/execution.md` and never commit or decide.
- Chain of command: the worker takes every work decision from the hub (approvals, design, priorities, scope). Owner decisions go hub, owner, hub. A worker asks the owner directly only for changes to the owner's config (settings.json, CLAUDE.md or core install, permissions), in one line, as the harness requires.
- Old orders keep working: "trabajemos con worker" and "delegá a un worker" mean hub worker; "trabajemos a la par" and "modo doble" mean hub en paralelo.
- When a mode starts, the hub renames its own session once with `set_session_title` (`session_id` "self"): `🧠 ` in front of its current title, nothing else changed; it skips the rename when the title already starts with `🧠 `. The marker stays until the session is archived, also when the mode ends. A CLI pane is titled `🤖 worker <task>` by the launcher.

## Sub chats (hub worker, hub en paralelo)
- One `start_session` per task: `initiation` "user_asked" (the owner's order for the mode is the ask), `context: "fresh"` with a `background` text of at least 80 characters, `use_worktree: true` only when the task touches repository files (a task with no repository files starts with `use_worktree: false` and its brief names the item folder), `source_branch` the base branch, `model` Sonnet. `start_session` creates the worktree and branch, and the hub records the branch from the result. For a CLI pane the hub creates them (`task start` row). The brief names the files, the validator and the report file. Start the description of every agent with `[Tn/rk]`.
- After the task passes verification and its commit, `archive_session` that sub chat. Its note reaches the hub when its turn ends.
- The `start_session` title of every sub chat is the worker title of `task-rollover` (Names): the session title with exactly one `🤖 ` marker in front.

## CLI panes (hub en paralelo, hub orquestador)
- Panes open only through the launcher, never with `Start-Process claude` or a hand-made terminal:
  - `node tools/hub/open-worker.mjs open --task <task> --cwd <worktree> --item <item> --brief <file>`: opens one pane, answers `OPENED`, `QUEUED <reason>` or `ERROR <reason>`.
  - `node tools/hub/open-worker.mjs close --task <task>`; `node tools/hub/open-worker.mjs list`; `node tools/hub/open-worker.mjs accounts`.
- The launcher runs `claude --model sonnet --effort high --dangerously-skip-permissions --name "🤖 worker <task>"` in one visible Windows Terminal window named `workers`, titled `🤖 worker <task>`, with the worker account (`CLAUDE_CONFIG_DIR` of `<home>/.claude-worker`, a different login from the hub's). It also passes `--remote-control`, so the owner can follow the pane from claude.ai/code or a phone, and `--append-system-prompt-file <brief>`, and the first prompt is `Start task <task> of item <item folder name>.`. A worker in another permission mode holds every message from bypass-mode sessions until the owner releases it.
- Before the pane starts, the launcher pre-accepts claude's trust and external CLAUDE.md imports dialogs in the worker profile for folders under `KAIZEN_HUB_TRUST_ROOTS` (`tools/hub/README.md`). A `WARN trust not pre-accepted: <reason>` line means the pane will stop on those dialogs: fix the reason, or answer the dialog in the pane.
- Records, the lock and the cap are machine-wide, in `<home>/.claude/kaizen/hub`, so two items share one count. A task id with a live record is refused.
- Layout while opening, with no close in between: 1 pane fills the window; 2 panes split left and right; 3 panes are two stacked on the left and one on the right; 4 panes are the 2x2 grid; never 3 columns. After a close live panes never move; the next pane goes where the launcher's placement table says.
- A pane runs with the Kaizen core installed in the worker profile and cannot commit or push. The hub reads the brief the pane was given from a file, which claude gets appended to its system prompt; the brief text never goes in a command line.

## Worker brief
Send the brief as a file and name it to the worker (sub chat prompt, or the launcher's `--brief`). Keep the Quota line of the worker's kind and delete the other:

```
You are the worker; I am the hub. Follow my orders; take every work decision from me.
Board: <path of STATUS.md and feature document>
Rules: Kaizen method; Sonnet only; never stage, commit or push (the hub commits); never decide design or scope.
Mode: <hub worker | hub en paralelo | hub orquestador>. Files you own: <paths>.
Board files are read-only for you: write only the files you own, your own report and your handoff file.
Report: write <item>/audits/<task>-worker-report.md (status, files changed, outputs, "N reported, M unique, K confirmed", open questions), then send me one SendMessage line as a notice.
Quota (CLI pane): stop at 95% of your own account, either window (5-hour or weekly), at a safe point; write the handoff file, then send the hub a one-line notice.
Quota (sub chat): you run on the hub account; stop at the hub stop (90% of the 5-hour window or 96% of the weekly window) when the hub asks, at a safe point; write the handoff file, then send the hub a one-line notice.
Start every agent description with [Tn/rk], where Tn is the id of the board row.
```

## Audits and metrics
- The hub runs the audits of the risk tier on each worker diff (`method/judges.md`): an Opus validator, plus Codex through the codex-audit wrapper at medium and high. When the worker wrote the code with Codex, Codex cannot audit it; the second auditor is the `critic` fallback of `method/judges.md`. Audits run before the commit.
- Every agent description starts with `[Tn/rk]`, where `Tn` is the id of the board row. Record ledger rows with `tools/metrics` (`method/execution.md`, Metrics rows) so every session is measured; a worker session records its own row with `node tools/metrics/metrics.mjs record <item-dir> session id=<its session id>`.
