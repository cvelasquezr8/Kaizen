# plan-lint
Lints a feature document or a STATUS.md board against the task-table rules, and checks the git claims written in it (sha, last commit, pushed, PR, version) against local history. Plain notes such as handoffs get the claim check only. No dependencies; Node 20+.

```
node tools/plan-lint/plan-lint.mjs <file>... [--repo <dir>]...
```
- Kind per file: a `## Tasks` or `## Task table` heading outside fences is a plan; else a table with Task and State columns is a board; else notes. A fourth outcome, could not check, is below.
- `--repo` (repeatable) names the repos to search. Default: the git top level of the file's folder. A path that is not a git repo makes its claims unverifiable; it never crashes the run.

## Rules
Rows whose State starts with `dropped` are skipped and cover no spec. Fenced blocks and inline code never produce findings or claims.
- `no-validator`: Validator empty, `-`, `—`, `TBD`, or no Validator column (plan).
- `no-expected`: no Expected cell and no `Expected:` in the row (plan).
- `no-risk`: Risk cell not starting with `normal` or `high` (a `-` falls back to the row), and no `risk normal` / `risk high` in the row (plan).
- `task-without-spec`: no `S#` and no `all` in the Spec cell, or in the whole row when there is no Spec column (plan).
- `spec-without-task`: an `S#` defined at a line start in `## Specs` that no row covers. Ranges `S1-S6`, `S1–S6`, `S1..S6`, lists `S2,S3` and `all` count (plan).
- `open-gap`: before `## Log`, per sentence: any `NEEDS CLARIFICATION`, or the word `GAP` with none of `non-blocking`, `closed`, `resolved`, `follow-up`; and a gap-register row (table with ID, Blocks, State) that is `open` and blocks something other than `none` (plan). Register rows are judged only by this row rule, never by the `GAP` word rule.
- `done-without-validator`: a `done` row with an empty Validator (board). In a plan the same row is `no-validator`.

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
- `2` usage error: no file, an unknown option, `--repo` without a value.
- `3` could not check: no failure, but a file is missing or unreadable, a `## Tasks` section has no table (list-shaped plans are not linted), or a notes file holds no claim at all.

## Limits
- The tool does not run `git fetch` and never uses the network. Pushed and not-pushed verdicts read remote-tracking branches as of the last fetch.
- PR state comes only from merge subjects in local history; no GitHub call.
- A plan whose tasks are a list, not a table, is could not check.

Exports for other tools: `parsePlan(text)`, `lintText(text, kind)`, `checkClaims(text, kind, repos)`, `main(argv)`.

Test: `node --test tools/plan-lint/plan-lint.test.mjs` (builds throw-away git repos in the temp folder).
