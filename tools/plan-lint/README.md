# plan-lint
Lints a feature document or a STATUS.md board against the task-table rules, and checks the git claims written in it (sha, last commit, pushed, PR, version) against local history. Plain notes such as handoffs get the claim check only. No dependencies; Node 20+.

```
node tools/plan-lint/plan-lint.mjs <file>... [--repo <dir>]... [--gate] [--proofs]
node tools/plan-lint/plan-lint.mjs --score <report>
node tools/plan-lint/plan-lint.mjs --prove <out> --mutant "<what is broken>" -- "<command>"
```
- Kind per file: a `## Tasks` or `## Task table` heading outside fences is a plan; else a table with Task and State columns is a board; else notes. A fourth outcome, could not check, is below.
- `--repo` (repeatable) names the repos to search. Default: the git top level of the file's folder. A path that is not a git repo makes its claims unverifiable; it never crashes the run.
- `--gate` adds the gate rules below to every file of kind plan; boards and notes get nothing more. `--proofs` adds the `no-fail-proof` rule (alone or with `--gate`). `--score <report>` and `--prove <out>` are separate modes (see Score and Fail proofs).

## Rules
Rows whose State starts with `dropped` are skipped and cover no spec. Fenced blocks and inline code never produce findings or claims.
- `no-validator`: Validator empty, `-`, `—`, `TBD`, or no Validator column (plan).
- `no-expected`: no Expected cell and no `Expected:` in the row (plan).
- `no-risk`: Risk cell not starting with `normal` or `high` (a `-` falls back to the row), and no `risk normal` / `risk high` in the row (plan).
- `task-without-spec`: no `S#` and no `all` in the Spec cell, or in the whole row when there is no Spec column (plan).
- `spec-without-task`: an `S#` defined at a line start in `## Specs` that no row covers. Ranges `S1-S6`, `S1–S6`, `S1..S6`, lists `S2,S3` and `all` count (plan).
- `open-gap`: before `## Log`, per sentence: any `NEEDS CLARIFICATION`, or the word `GAP` with none of `non-blocking`, `closed`, `resolved`, `follow-up`; and a gap-register row (table with ID, Blocks, State) that is `open` and blocks something other than `none` (plan). Register rows are judged only by this row rule, never by the `GAP` word rule.
- `done-without-validator`: a `done` row with an empty Validator (board). In a plan the same row is `no-validator`.

## Gate (--gate)
Opt-in rules a plan judge keeps deducting for, run before the judge sees the plan. Findings print like the rules above and fail the file (exit 1). Fenced blocks are skipped; dropped rows are skipped.
- `spec-no-validator`, `spec-no-boundary`, `spec-no-negative`: a spec in `## Specs` (from its `S<n>` line to the next spec or heading) has no `Validator:`, `Boundary:` or `Negative:`.
- `no-validator`, `no-expected`: a row of the first table under `## Final review` or `## Audit table` has an empty Validator (`-`, `—`, `TBD` count as empty), or no Expected cell and no `Expected:` in the row. Same messages as the task rows.
- `masked-exit`: a validator command has `; echo`, `&& echo`, `|| echo`, `|| true`, `|| exit 0`, or a single pipe into `tail`, `head`, `grep`, `findstr` or `Select-String`. `pipefail` exempts the pipe only when the command starts with `set -o pipefail` or a `set -<letters>o pipefail` form (`set -euo pipefail`) followed by `;` or `&&`; `set +o pipefail` and the word anywhere else do not. Commands are the backticked spans of the Validator cell (`\|` restored to `|`), else the raw cell (only `\|` unescaped, outer spaces trimmed); task rows and the first table under `## Final review` or `## Audit table`. Quoted strings (`'...'`, `"..."`) are replaced by a placeholder word before matching, so text inside them never counts.
- `keyword-check`: every segment of a command (split on `&&`, `||`, `;`, `|`, after quoted strings are replaced) starts with `grep`, `git grep`, `findstr`, `Select-String`, `ls`, `cat`, `test`, `[`, `echo`, `type` or `dir`, so it runs nothing. A segment starting with `!` is an absence check and passes.
- `inexact-expected`: Expected (the cell, else the text after `Expected:` in the row, up to the end of its own cell) has no digit, quoted or backticked string or capital word of 2+ letters, or holds `or more`, `at least`, `about`, `some`, `several`, `non-empty`, `exists`, `etc` or `e.g.`.
- `no-evidence`: no `## Evidence` section.
- `untagged-claim`: an Evidence item (list item or table row) has no `VERIFIED`, `OWNER-SAID`, `ASSUMED` or `GAP` tag and the section lead has none either.
- `unsaved-evidence`: a VERIFIED item (own tag, or inherited from the lead) cites no `path:N` or `path:N-M` and no path ending in `.txt`, `.log`, `.json`, `.jsonl`, `.md`, `.csv` or `.out`.
- `no-date`: a VERIFIED item has no `YYYY-MM-DD` in the item or the lead.
- `bad-locator`: a `path:N` or `path:N-M` on any line of the Evidence section (lead and paragraphs included, fences skipped) names a file found nowhere, a line beyond its end, or an invalid range (`N` below 1, or `M` below `N`: `<path>:<N>-<M> is not a valid line range`). A backticked span that is exactly `path:N` or `path:N-M` is one locator even with spaces in the path; dotfile names such as `.gitignore:1` are locators. A token with no `/` or `\` that is found nowhere (`host:443`, a bare word) is skipped; one with a separator is reported. Resolved as given when absolute, `~/` from the home folder, else from the plan's folder, its parent, its grandparent, then each repo. URLs and tokens holding `<` or `*` are skipped.
- `risk-unanswered`: a top-level `## Risks` item (a list item with 0 to 3 leading spaces) has no `Answer:`, `Validator:`, `Validators:` or `Residual:`.
- `premortem-gap`: `## Risks` names no misclassification risk (`misclassif`, `false positive`, `false negative`) or no incomplete-enforcement risk (`enforce`, `bypass`). Reported on the heading, or line 1 when the section is missing.
- `rollback-gap`: a high task (risk read as above) is named by no Risks item holding `Rollback:`; or a high task exists and the section has no `Installed state:` (on the heading).
- `two-outcomes`: a task name has ` and `, ` plus `, ` + ` or ` & `.
- `no-depends`: a task row has no `depends on`.
- `no-shell`: no line starting `Shell:` before `## Log` (line 1).
- `task-no-estimate`: a live row of `## Tasks` or `## Final review` has no `est <n> min` (n >= 1, in any cell), e.g. `est 30 min`; `est 0 min` and `estimate 45 minutes` do not count. `metrics estimate <plan> --record` sums these tokens.

## Fail proofs (--proofs, --prove)
A judge scores a validator 0 when it can false-succeed. The answer is proof: run each validator once against a broken state (its mutant), see it fail, and save that run. The rule checks the saved file.
- `no-fail-proof`: a live task row or final-review row (the rows the gate reads) has more than one command in its Validator (two or more backticked spans: `<name>: validator has <n> commands; a fail proof needs one`); or no `Fail proof: <path>` (backticked, or a bare token ending at whitespace, `;` or `|`); or the file is not found (resolved like evidence locators); or its first line is not `proof: command <c>` with `<c>` equal, after trim, to the row's validator command (a cell with no backticks is the raw cell, `*` kept, `\|` unescaped); or it has no `proof: mutant <text>` line; or its last non-empty line is not `proof: exit <n>` with `1 <= n <= 125` (126 and 127 are bash's not-runnable and not-found, above that a signal: none is a failing validator). One finding per row. Plans only.
- `--prove <out> --mutant "<text>" -- "<command>"` takes the command as exactly one argument, records it verbatim and runs it with `bash -c` (Git Bash on Windows), in the current folder, with the inherited environment, and writes `<out>` (parent folders created): `proof: command <c>`, `proof: mutant <text>`, `proof: cwd <folder>`, the captured stdout then stderr, and `proof: exit <n>`. A child ended by a signal records `proof: exit signal <name>`.
- Exit codes of `--prove`: `0` the command failed as expected (`prove: FAILED AS EXPECTED (exit <n>) -> <out>`); `1` it passed on the mutant (`prove: the command passed on the mutant; it cannot be shown to fail`, the file is still written) or was ended by a signal (not a valid proof; the file is still written); `2` usage (no `<out>`, no or empty `--mutant`, no `--`, empty command, or combined with files, `--gate`, `--proofs` or `--score`) or more than one argument after `--` (`prove: pass the command as one quoted argument`); `3` bash could not be started.

## Score (--score)
Reads a plan judge report and computes the total itself: the nine rubric rows, gates (a) to (g) and the stated total. Rows and gates are read only from table rows (`|`) and list items (`-`, `*`, `+`, `1.`), never from paragraphs or headings. In a table row the score is read only from the first cell after the row-name cell; in a list item from the rest of its text. A score is `x/y`, else `full`, `half`, `zero`, else the first number. A gate verdict is the first word after the gate letter (a list item) or the first cell after the label cell (a table row) and must be exactly `PASS` or `FAIL` (bold allowed); `- (a) Expected PASS; actual FAIL` is not a gate line. Only one report, no other file, no `--gate` and no `--proofs`. Output, problems first:
- `bad-denominator: <row> x/y (rubric <points>)`, `bad-score: <row> x/y` (a score that is not 0, half the points or the full points: not approved), `missing: <row>`, `missing: gate (<letter>)`.
- `mismatch: stated <m>, rows sum <n>` when the stated total differs from the rows by more than 0.001.
- `plan-score: <n>/100; stated <m|none>; gates <p> PASS <f> FAIL; APPROVED|NOT APPROVED`. APPROVED needs 90 or more and seven PASS gates.
- Exit `0` approved and consistent; `1` not approved, a mismatch, a bad denominator or a bad score; `2` usage; `3` a row or gate is missing, or the report is unreadable (`plan-score: COULD NOT CHECK (<reason>)`).

## Claims
Judged per sentence, outside fences and inline code. A sentence ends after `.` or `;` plus a space and at a table cell separator `|`, and it continues across the soft-wrapped lines of one paragraph (a blank line, heading, table row, fence or list item starts a new block). The finding or claim is reported on the line where the sha or the `GAP` word sits. Push wording: when a sentence holds only one polarity (only `pushed`, or only negated forms) every sha in it takes that status; when it holds both, each sha takes the wording of its own clause (cut at `,`, `;`, `and`, `but`, `while`, `whereas`, `though`, `although`, `yet`), and a sha in a clause with no push wording is a plain sha claim. A last-commit phrase claims the first sha after it in the same sentence (commas between are fine); other shas there are plain sha claims. In a plan, only sha existence is read in the Log. Verdicts: holds, stale, unverifiable. A stale claim fails the file; unverifiable never does and is only counted.
- sha (7-40 hex with a digit and a letter, not part of a UUID or a longer word): holds when it is a commit in a repo, else unverifiable.
- `last commit` / `last local commit` / `HEAD is` / `HEAD at` / `HEAD is now at` before the sha in the sentence: holds when it is that repo's HEAD, stale when the commit exists but is not HEAD.
- `not pushed`, `not yet pushed`, `never pushed`, `hasn't been pushed`, `wasn't pushed`, `unpushed` in the sha's clause: stale when a remote-tracking branch holds it, holds when none does, unverifiable when the repo has no remote-tracking branch.
- `pushed` (not negated) in the sha's clause: holds when a remote-tracking branch holds it, stale when none does.
- PR (`PR #N`, `pull/N`, `owner/repo#N`): when local history has `Merge pull request #N` or `(#N)` in a subject, a sentence saying `open`, `not merged` or `draft` is stale and one saying `merged` holds; otherwise unverifiable.
- Version (`vX.Y.Z`, or `X.Y.Z` in a sentence with `version`): stale when the sentence says `latest` or `current` and a higher semver tag exists; holds when tag `vX.Y.Z` or `X.Y.Z` exists; else unverifiable.

## Output
One line per finding `<file>:<line>: <rule>: <message>` and per stale claim `<file>:<line>: stale: <claim>: <why>` (lines are 1-based). Per file `<file>: PASS|FAIL|COULD NOT CHECK (<kind>; <n> findings; claims <h> holds, <s> stale, <u> unverifiable)`; a could-not-check file also gets a `<file>: could not check: <reason>` line. The last line is `plan-lint: PASS|FAIL|COULD NOT CHECK`.

Exit codes:
- `0` pass.
- `1` fail: any finding or stale claim in any file (wins over 3).
- `2` usage error: no file, an unknown option, `--repo` or `--score` without a value, `--score` with another file, `--gate` or `--proofs`, or a bad `--prove` call.
- `3` could not check: no failure, but a file is missing or unreadable, a `## Tasks` section has no table (list-shaped plans are not linted), or a notes file holds no claim at all.

## Limits
- The tool does not run `git fetch` and never uses the network. Pushed and not-pushed verdicts read remote-tracking branches as of the last fetch.
- PR state comes only from merge subjects in local history; no GitHub call.
- A plan whose tasks are a list, not a table, is could not check.
- A locator path holding spaces is read only as a whole backticked span `path:N` or `path:N-M`; outside backticks it is cut at the first space.

Exports for other tools: `parsePlan(text)`, `lintText(text, kind)`, `checkClaims(text, kind, repos)`, `main(argv)`; `gateText(text, { file, repos })` and `proofsText(text, { file, repos })` from `gate.mjs`; `RUBRIC` and `scoreText(text)` from `score.mjs`.

Test: `node --test tools/plan-lint/plan-lint.test.mjs tools/plan-lint/gate.test.mjs tools/plan-lint/score.test.mjs` (builds throw-away git repos and plans in the temp folder).
