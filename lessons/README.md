# Lessons library
Method lessons of Kaizen, one file per lesson. Entry fields and rules: `method/lessons.md`, Library.

## Routing
Owner rule: a Kaizen lesson goes into Kaizen; a project lesson (a page down because of the project's cache server, say) is a rule or lesson of that project, not of Kaizen.
- Method lesson (how the agent, the tools or the method worked): a file here.
- Project lesson (business rules, environments, services, data of one project): the project's own rules, `.kaizen/overrides.md` in the project root; when the project has none, the item folder. One that must be a skill, script or hook goes, with the owner's OK, into the store of `tools/project`.
- Dropped: not a lesson, or already written where it is followed (name that file in Reason).
- Each task also has a ledger row of kind `lesson` (`task`, `note`): `none`, `kaizen:<file>`, `project:<file>` or `dropped:<reason>`. `none` after a signal is refused by the close check. For this row a signal is a confirmed finding, any `correction` row or any `owner-correction` row, which is not the list of what starts the improvement loop. The gap is shown; in log mode it is only written to the compliance log; `metrics report` shows the coverage. In `kaizen:<file>` the file is relative to `lessons/`, and two rules of the close hook, `lesson-file` and `lesson-probe`, look at it; for now they only record.

Every item whose `TODO.md` has `Lesson:` (or `Lesson for <x>:`) lines, on any line of the file, keeps `LESSONS.md` in the item folder with one routing row per lesson:

| Date | Lesson | Route | Where | Reason |
|---|---|---|---|---|
| 2026-12-15 | first words of the lesson, as written in the Log | kaizen | lessons/2026-12-15-example.md | method lesson: how parallel sessions install |

- One row routes one lesson. Date: the date of the Log line. Lesson: at least 10 characters, a prefix of the lesson text in the Log (spaces collapsed).
- Route `kaizen`: Where is a file under `lessons/` that has `- Cue:`, `- Evidence:` and `- Probe result:` lines.
- Route `project`: Where is an existing file other than `LESSONS.md`, relative to the item folder or absolute, that contains the row's Lesson text (the project's `.kaizen/overrides.md`, or a `PROJECT-LESSONS.md` in the item folder). Where may also be a file in the store of `tools/project`, such as the `SKILL.md` of a project skill, as an absolute path. The words must be in the source before `add`: an edit in the store turns the item off. Before the item is removed or loses the words, copy them to `PROJECT-LESSONS.md` and point the row there.
- Route `dropped`: Reason is required.
- Check: `node checks/check-lessons.mjs <item-dir> [--kaizen-root <dir>]` prints `LESSONS OK n/n routed`, else names each unrouted lesson, orphan or bad row and exits 1.

## Cue keys
A lesson file is named `YYYY-MM-DD-<name>.md`: `--library`, `--keys` and the session rule `lesson-ladder` read no other file. It also has these lines:
- Cue key: one slug that names the failure (lowercase letters, digits and `-`), the same in every lesson about it.
- Next step: needed from the second lesson of a key, in the order of the file names: `script:`, `hook:` or `none:` followed by a path, `to build` or a reason.
- `node checks/check-lessons.mjs --library [--kaizen-root <dir>]` prints `LIBRARY OK <n> lessons, <k> keys`, else one `FAIL` line for each wrong file and `LIBRARY FAIL <bad>/<n>`, exit 1.
- `node checks/check-lessons.mjs --keys [--kaizen-root <dir>]` prints each key in use with its lessons: read it before writing a key.

## Unprobed entries
A lesson routed here before any probe ran is still written with the full entry format, with `- Probe result: unprobed.`, `- Label: confounded.` and `- Decision: deferred (unprobed).` It is a candidate, not an adopted rule; a probe decides it later. An adopted lesson needs its probe result and its control run, and the check refuses it without them. Lessons here never carry item numbers, task ids, private paths or project names.

## Retirement data
What a retirement review reads: the guard log (`logs/guards.jsonl` in the Kaizen home; `node hooks/lib/guard-report.mjs` prints per guard the would-deny count, sessions, the verdicts per rule (an enforce-mode guard logs `deny`, not `would-deny`) and the last would-deny lines), the item ledger (`<item>/metrics/ledger.jsonl`) and `METRICS-REPORT.md` (findings and cost per confirmed finding per auditor), the weekly report (`node tools/metrics/metrics.mjs week`: `WEEKLY-REPORT-<date>.md` and `.json`), the audit reports (which check caught what) and `lessons/` (why a rule was added). Not counted today: how often a skill or method file is read.
