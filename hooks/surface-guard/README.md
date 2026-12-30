# surface-guard
PreToolUse guard for the editor tools `Write`, `Edit`, `MultiEdit` and `NotebookEdit` (`tool_input.file_path`, `notebook_path` for `NotebookEdit`). A `worker` subagent may edit only the files its brief declares with `Surface:` lines; an edit outside them is a deny finding (the surface rules). An edit of the main thread is asked for its lane line and, in the Item lane, for a worker (see "Edits of the main thread"). It reads transcripts and resolves paths; it never runs git or a command.

## What it judges
The surface rules judge only a call with `agent_type` `worker`, a non-empty `agent_id` and one of the four editor tools. The main thread, other agents, `Read` and `Bash` calls get no finding from them, and they read no brief and write no decision-log line for them; the shared core still loads its config and records the run. The guard does not judge shell writes (`>`, `tee`, `sed -i`) or the free-text `## Allowed edit surfaces` list of a brief.

## The brief lines
The brief is the first user message of the worker's transcript. The guard reads these lines, anywhere in it, one per line, starting at the first character of the line (an indented `Surface:` line is not a declaration) with an optional leading `- ` or `* `:

| Line | Meaning |
| --- | --- |
| `Surface root: <absolute folder>` | at most one; the base for relative `Surface:` values (without it the hook input's `cwd`) |
| `Surface: <path>` | repeatable; one allowed file or folder |

- A value is the first backtick span when it starts with a backtick (a note may follow it: ``Surface: `a/b.txt` (new)``), else the rest of the line, trimmed (a path may hold spaces; nothing else may follow it).
- A value ending in `/` or `\`, or naming an existing folder, is a folder and covers everything under it (a look-alike such as `hooks/sg-x/` is not under `hooks/sg/`); any other value is exactly one file.
- No globs: `[`, `*` and `?` are literal characters.
- Lines between two ``` fence lines are ignored, so a brief that quotes a template is not changed by it.
- A file whose real path is inside the session scratch folder (`scratchpad_dir` of the hook input, shared by the main thread and its subagents) is inside without a `Surface:` line; no other temp folder is exempt. The exemption is off when that value is missing, relative, not an existing folder, a filesystem root, or holds the `cwd` or the `Surface root`.
- The surface is fixed by the first brief: more surface needs a new brief (a new worker).
- On Windows a Git Bash path `/d/x` names the folder `x` on drive D.

Paths are resolved with `path.resolve` (so `..` collapses), then to the real path (a link or junction is followed; a path that does not exist yet uses its nearest existing folder; a dangling link on it is read and its target resolved, at most 40 hops), then compared case-folded on Windows. A relative edited path resolves against `cwd`.

## Brief lookup
The ids must match `^[A-Za-z0-9_-]+$`. The transcript is, in order: `agent_transcript_path` when given; `transcript_path` when its file name is `agent-<agent_id>.jsonl`; else `<dirname of transcript_path>/<session_id>/subagents/agent-<agent_id>.jsonl`. Only the first 1 MiB is read; the first row with `type` user is the brief (its content is a string or text blocks). A first line that does not end inside 1 MiB is not found.

## Verdicts
Order: not a worker -> nothing; brief not found -> info; no `Surface:` line -> info; two roots or a relative root -> info; inside an entry or the session scratch folder -> nothing; else deny finding. A link on the edited path that cannot be resolved (hop limit, loop, unreadable) is a deny finding too, never inside. A `Surface:` entry whose own path cannot be resolved matches nothing; the other entries are judged as usual. The text is fixed (never a path, a file name or brief text).

| Rule | Verdict | Reason |
| --- | --- | --- |
| `outside-surface` | deny | `This edit is outside the Surface lines of your brief.` and `Recover:` stop and report the candidate path to the orchestrator |
| `no-surface` | info (logged only) | `brief not found`, `no Surface line in the brief`, `ambiguous Surface root` or `could not check` |

When the edited path is a test file (a name `*.test.<ext>`, `*.spec.<ext>`, `*_test.<ext>` or `test_*.py`, or a folder `test`, `tests` or `__tests__` below the `Surface root` (else the `cwd`), so a folder above it never counts; case-folded), the same `outside-surface` rule uses the fixed reason `This edit changes a test file outside the Surface lines of your brief; never edit, skip or loosen a test to make it pass.` and `Recover:` `stop and send the exact question to the orchestrator (agents/worker.md, While working).` The rule name is unchanged, so existing configs and allowlists keep covering test files.

The rule catches its own errors: an unreadable transcript, a missing `file_path` or a relative path with a non-string `cwd` is an info line, never a deny.

## Edits of the main thread
Two rules that record first (`recordsFirst`, see `hooks/lib/README.md`). They judge only the main thread (no `agent_id`) and never a worker pane (`KAIZEN_ROLE=worker` or a `.claude-worker` config folder). A file inside the session scratch folder (as above) is never judged.

| Rule | Records an edit |
| --- | --- |
| `lane` | of a file inside a git repository (a `.git` folder or file in a folder above it) or inside `KAIZEN_ITEMS_ROOT`, when the session named no lane line or its last one says Answer. `Recover:` say `Kaizen: Change` or `Kaizen: Item` in a message before the one that edits |
| `main-code` | of a file that is not docs or config (the extension rule of `tools/risk-tier`), in the same places, when the last lane line says Item. `Recover:` brief a worker for this edit |

- The lane line is `Kaizen: Answer`, `Kaizen: Change` or `Kaizen: Item` in a text of the assistant; the last one counts (`hooks/lib/lane.mjs`, which the close hook reads it with too).
- A session whose first message (typed, or the prompt of the session that started it) says `you are the` or `you are a`, then up to two words, then `worker`, in any letter case and outside double quotes and code ticks, is judged by neither rule: its lane belongs to the request of the session that started it.
- The message that names a lane can reach the transcript after the hook of its own edit runs, so the recover text asks for the lane line in an earlier message, and both rules ask only once an earlier edit call of the main thread, made after the last lane line (anywhere when there is none), has succeeded outside the scratch folder; for `main-code` that earlier edit is of code too. Earlier edits are judged by the text of their path, none is opened. A session with one single edit is therefore not asked.
- The transcript (`transcript_path`) is read whole, once per edit. The clock is looked at before the read and between its lines, with a limit of 2 s (less when the time budget of the guard is nearly gone). A read under way is not cut, so a transcript over 256 MB is not read. A call with no `transcript_path` is not judged.
- Each edit that cannot be judged writes one `info` line of the rule `lane` that ends in its cause: `path`, `transcript`, `time` or `risk tier`. It is one line per edit, not per session, since the guard core logs every `info` finding.
- No path of another host, no pipe and no device is opened: not the edited file, an earlier one or the transcript. When the edited path, the `cwd` or the scratch folder of the call is one, the edit is not judged (cause `path`). The share of WSL counts as this machine. The items root is compared by text.
- Mode: `log` whatever the mode of the guard. One `would-deny` line per rule and session, and nothing is counted toward the session deny ceiling. To block, set the rule itself: `"surface-guard": { "mode": "log", "rules": { "lane": "enforce" } }` (the same for `main-code`). The allowlist `subject` is the real path of the edited file.
- Not judged: a file written through the shell (`>`, `tee`, `sed -i`, a script, `git apply`) or by a tool that is not one of the four, and the edits of a subagent.

Accepted limits, while the rules record:
- A link or a mapped drive on this machine that leads to another host is followed.
- Entries that name another session are not read, so a forked session does not inherit the lane or the first message of the session it was forked from.
- A session that becomes a worker by a later message is judged, since only its first message is read.
- A relative path of an earlier edit is read from the folder of the hook.
- A session whose `cwd` is the root of a WSL distribution (`//wsl.localhost/<distro>/`, with no folder after it) is not judged (cause `path`).
- A damaged line of the transcript is skipped in silence.
- A lane is read only from the text blocks of the assistant (a message stored as one string names none), and a lane line quoted inside a sentence counts.
- Any `.git` entry, and any file under the items root, counts; git is not asked.
- Once per session is best effort: while the state lock stays held for about 300 ms, the line is written again.

## Mode
The surface rules ship in log mode (no entry in `hooks/guards.default.json`): an outside edit is logged `would-deny` and the call proceeds. To enforce, set `"surface-guard": { "mode": "enforce" }` in `~/.claude/kaizen/guards.json`, or only the rule with `"rules": { "outside-surface": "enforce" }`.

Allowlist entry (`allow` array of `guards.json`): `{ "guard": "surface-guard", "rule": "outside-surface", "match": "<regex>", "reason": "<why>" }`. The `match` is a regular expression tested against the resolved real path of the edited file.

## Inherited from the shared core
- A crash outside the rule (a bad `guards.json`, a failed log write, a missing module) exits 1, and the snippet's `"onFailure": "block"` blocks the call in every mode, main thread included.
- A deny finding of `outside-surface`, also `would-deny` in log mode, takes the shared state lock (a lock held past 3 s is a `guard-budget` deny in every mode) and counts toward the session deny ceiling every guard shares (at 20 the enforce rules of all guards answer ask). Inside edits and info findings never take the lock.

## Test
`node --test hooks/surface-guard/surface-guard.test.mjs`. It spawns the guard with a temporary `KAIZEN_GUARD_HOME` and one `mkdtemp` folder for the fixtures.
