# instructions-log
InstructionsLoaded hook. Records which instruction files Claude Code loaded in each session, so the doctor can prove the Kaizen core block was among them.

Why: the owner asked for a record of which instruction files load per session, and for a doctor check that the core block (the `kaizen-core` markers in `~/.claude/CLAUDE.md`) is one of them. A core block that is in the file but never loaded is the failure the file-only `core` check cannot see.

- Event: `InstructionsLoaded`, no matcher. It fires when a `CLAUDE.md` or `.claude/rules/*.md` file loads: at session start, on lazy loads, and again after compaction. It is observe-only: the exit code is ignored, JSON output is discarded, and it cannot block or add context.
- Input fields used: `session_id`, `file_path` (absolute), `memory_type` (`User`, `Project`, `Local`, `Managed`), `load_reason` (`session_start`, `nested_traversal`, `path_glob_match`, `include`, `compact`) and, for an include, `parent_file_path`. Nothing else is read.
- Output: one JSON line per load appended to `<kaizen home>/logs/instructions.jsonl`: `{ time, session, file, memoryType, loadReason, parent? }`. `time` is ISO 8601 UTC, `parent` is present only for an include. File contents, globs, the transcript path and the prompt are never read or logged.
- Kaizen home is resolved like the guards do (`guardHome()` from `hooks/lib/guard-core.mjs`; `KAIZEN_GUARD_HOME` replaces it, for tests): the installed `kaizen/` folder, or `~/.claude/kaizen` when run from a clone.
- Bound: when the log passes 128 KiB the hook rewrites it with its newest 200 lines, through a temp file in `logs/` and a rename, so a reader never sees a half-written log. The append and the trim share one lock file (`logs/instructions.lock`, stale after 10 s), so no record is lost; a hook that cannot take the lock within about 1.5 s appends without trimming, and a failed trim prints one fixed stderr line without paths.
- Fails open: bad input (not JSON, not an object, no `file_path`) or a failed write prints one `instructions-log: ...` line on stderr and exits 0.

Doctor check `instructions-core` (`checks/doctor.mjs`): reads the log of the installed Kaizen folder and takes the most recent session that has records (the session of the last valid line; damaged lines are skipped).
- `OK`: one of its records is `~/.claude/CLAUDE.md` (path compared like the doctor compares paths) and that file has a `<!-- kaizen-core:start -->` line followed by a `<!-- kaizen-core:end -->` line.
- `BROKEN`: the session has `session_start` records but none is the user `CLAUDE.md`, or the file lacks the markers (or is missing).
- `UNKNOWN`: no log, or no valid record yet; or the latest session has no `session_start` record (trimmed out of the log, or a resumed/subagent session). Start a new session to record. This is not BROKEN, but it makes the doctor exit 3, so a fresh install reports UNKNOWN until the first session after the hook was installed.
- The detail names the first 8 characters of the session id and the record count.

Not stated in the Claude Code documentation, so unverified: whether `@path` imports fire a record of their own (`load_reason: include` is implied), and whether `~/.claude/CLAUDE.md` itself fires (`memory_type: User` is implied). If the user file never fires, the check reports BROKEN on a healthy install; confirm with a live session and read the log before trusting it.

Test: `node --test hooks/instructions-log/instructions-log.test.mjs`.
