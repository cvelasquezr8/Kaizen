# Changelog
Read when: Why the method changed

Older entries: `changelog/2026-12-04.md` (2026-12-04), `changelog/2026-12-05.md` (2026-12-05 to 2026-12-09), `changelog/2026-12-10.md` (2026-12-10 to 2026-12-11), `changelog/2026-12-14.md` (2026-12-14), `changelog/2026-12-15.md` (2026-12-15, first part), `changelog/2026-12-16.md` (2026-12-15, second part), `changelog/2026-12-16b.md` (2026-12-16, first part), `changelog/2026-12-16c.md` (2026-12-16, second part), `changelog/2026-12-17.md` (2026-12-17, first part), `changelog/2026-12-17b.md` (2026-12-17, second part), `changelog/2026-12-18.md` (2026-12-18), `changelog/2026-12-21.md` (2026-12-21), `changelog/2026-12-22.md` (2026-12-22).

## 2026-12-28
- **metrics rule refuses:** the Stop hook now sends back a session that worked on a done task whose metrics rows are missing. `KAIZEN_METRICS_GATE=closer` is the fallback mode, which refuses only the session that closed the task, and `KAIZEN_METRICS_GATE=off` turns the rule off for one session.
- **late and reopened tasks:** a task recorded late or reopened keeps a true end time or none, and `metrics measure` never states that Codex did not audit while a Codex report is on file.
- **skipped close steps:** the Stop hook names the steps a closed task left no trace of, and a plan approval that was not recorded (`metrics estimate --record --quote`).
- **owner corrections:** a typed message that starts with the fixed word asks for its `owner-correction` row.
- The security reviewer's brief stays as it is: a blind probe of seven extra lines found no more known defects (9 against 9), `lessons/2026-12-28-security-lens-bundle.md`.
- **faster test suite:** What: `tools/suite` runs several test files at a time with `--jobs <n>`, largest first, under one lease of the memory queue; the installer tests are split into eight files that share a read-only copy, and the method check tests reuse one copy. Why: one file at a time the whole suite took about three hours, and most of what was left was copying Kaizen for each test. No test was removed.
- **suite lease, start budget, `go-testing` excluded:** `tools/suite/README.md`, `checks/README.md`, `catalog/skills.md`.
- **weekly report:** partial weeks, first-pass yield: `tools/metrics/README.md`.
- **`publish-guard`, rule `local-merge`:** in log mode, notices a git merge or pull of another branch into main, master, develop or developer; the approved-work list or the owner's words open it.
- **`commit-guard`, rule `account`:** in log mode, compares the author and committer address with a private map of folders (`kaizen/accounts.json`); a folder with no entry is a question, and no address reaches a log.
- **new hook `quota-guard`:** in log mode and fail-open: no new agents at 90% of the 5-hour window or 96% of the weekly one, by the readings of `tools/usage`; a missing or old reading lets the launch go on and says so.
- **`check-hooks` and catalog:** a guard that says it is advisory needs no `onFailure`; the catalog lists as excluded the skill router and the prompt cache mod, and as replaced two third-party agents; none is installed.
- **`judge-tripwire` outside a repo:** a session that starts outside every repository is checked in the repos it wrote in; with none, its transcript is still checked, and a clean one stays `could-not-check`, which liveness counts instead of calling the hook BROKEN.

## 2026-12-27
- **metrics on every task:** the Stop hook checks each done task for its estimate, audit, lesson and measure rows.
- **four guard rules enforced:** What: the shipped `hooks/guards.default.json` now sets `force-push`, `git-clean` and `no-verify` (`danger-guard`) and `ai-attribution` (`commit-guard`) to `enforce`. Four more stay in log mode until their false blocks are fixed: `internal-id` (it flags commits to a private notes repository, where ids are normal content), `private-term` (it flags a project whose own subject is a listed term), `staged-sensitive` (it flags environment files a project versions on purpose) and `git-add-sensitive` (the same environment files, while `git add -A` passes it anyway). A reinstall keeps an edited `kaizen/guards.json` as it is, so the new default reaches such a profile only by editing that file. Why: a rule in log mode blocks nothing, and these four had no recorded false block.

## 2026-12-26
- **risk panel:** What: at the high tier the panel is one blind critic that applies the three lenses in one report; three separate lens agents run only for a diff that touches a guard or the shell parser, or when the plan's flag says `risk high, three-agent panel`; the panel round gets its own audit row in the ledger. Why: panels found blocking defects no other auditor found, so the panel stays, but three agents per round cost about three times one, and its rounds left no audit row.
- **plan approval:** What: the judge's score is advice; a plan is approved when the hard gates pass, every confirmed cutting finding is fixed and a blind recheck finds the fixes in place. Why: the 90-point bar was waived far more often than it was met, a plan that scored 100 still failed its build audits, and each round of fixes drew new findings on the fixes.
- **context limit:** What: the `Context limit:` line in `method/runtime.md` goes from 200k to 600k tokens and says what a probe showed (no quality difference up to about 280k, no clear cost difference, nothing above that probed) and that the limit is the owner's choice; a guidance line sends a request unrelated to the session's work to a new or cleared session; the probe is recorded in `lessons/2026-12-26-context-limit-cost.md`. Why: the limit was adopted without a probe, and sessions were closing too early at 200k.

## 2026-12-25
- **context limit:** What: one `Context limit:` line in `method/runtime.md` (200k tokens, hub and task sessions alike) replaces the percent of the window and its cap; the other places point to it and `check-method` fails when another place states a context limit. Why: a share of the window is not one number, because windows differ.
- **inbox and graph queries retired:** What: the research inbox rule and the `inbox/` folder are gone; research results go in the business brief and unknowns in the gap register, written inside an approved Item. The `Graph queries` section of `method/brain.md` is gone; the graphify row stays in `catalog/mcp.md`, and the `docs` skill points there for graph queries. Why: both were marked rules never practiced, and the brief and the register already hold what the inbox held.

## 2026-12-24
- **hub-viewer:** read-only collector of an item's state in `tools/hub-viewer`; writes nothing.

## 2026-12-23
- **role marker in session titles:** in hub modes the hub title starts with `🧠 ` and a worker sub chat title with `🤖 `, so the owner can tell them apart in the session list. The two title parsers (`item-tasks`, `metrics week`) skip the marker. A worker CLI pane is titled `🤖 worker <task>`.
- **dead session in edit-collision:** a killed session (a worker pane closed by the launcher) counted as open for 15 minutes and stopped the next pane on the Collision question. It now counts for 3 minutes after its last heartbeat, and a resumed session rewrites its ledger at once. `skills/hub-worker/lifecycle.md` says where a correction round runs, how a pane validator is written, and that board files are read-only for the worker.
- **five method files split:** whole sections moved to new files so the old ones have room again: the risk flag and challenge step to `method/risk.md`, the worker brief to `method/worker-brief.md`, the lesson library, ladder and retirement to `method/lessons.md`, the hidden judge and score to `method/hidden-judge.md`, the watchdog to `method/watchdog.md`. The CORE table has a row for each, and pointers follow the text. No rule changed; the packet policy line in `method/judges.md` lost its not-practiced marker, since the audit packet quotes the policy.
