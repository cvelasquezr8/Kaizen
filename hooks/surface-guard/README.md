# surface-guard
PreToolUse guard for the editor tools `Write`, `Edit`, `MultiEdit` and `NotebookEdit` (`tool_input.file_path`, `notebook_path` for `NotebookEdit`). A `worker` subagent may edit only the files its brief declares with `Surface:` lines; an edit outside them is a deny finding. It reads the worker's transcript and resolves paths; it never runs git or a command.

## What it judges
Only a call with `agent_type` `worker`, a non-empty `agent_id` and one of the four editor tools. The main thread, other agents, `Read` and `Bash` calls get no finding, and the surface rules read no brief and write no decision-log line for them; the shared core still loads its config and records the run. It does not judge shell writes (`>`, `tee`, `sed -i`) or the free-text `## Allowed edit surfaces` list of a brief.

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

## Mode
It ships in log mode (no entry in `hooks/guards.default.json`): an outside edit is logged `would-deny` and the call proceeds. To enforce, set `"surface-guard": { "mode": "enforce" }` in `~/.claude/kaizen/guards.json`, or only the rule with `"rules": { "outside-surface": "enforce" }`.

Allowlist entry (`allow` array of `guards.json`): `{ "guard": "surface-guard", "rule": "outside-surface", "match": "<regex>", "reason": "<why>" }`. The `match` is a regular expression tested against the resolved real path of the edited file.

## Inherited from the shared core
- A crash outside the rule (a bad `guards.json`, a failed log write, a missing module) exits 1, and the snippet's `"onFailure": "block"` blocks the call in every mode, main thread included.
- A deny finding, also `would-deny` in log mode, takes the shared state lock (a lock held past 3 s is a `guard-budget` deny in every mode) and counts toward the session deny ceiling every guard shares (at 20 the enforce rules of all guards answer ask). Inside edits and info findings never take the lock.

## Test
`node --test hooks/surface-guard/surface-guard.test.mjs`. It spawns the guard with a temporary `KAIZEN_GUARD_HOME` and one `mkdtemp` folder for the fixtures.
