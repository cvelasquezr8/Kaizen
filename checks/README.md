# Kaizen checks
Read-only validators, no dependencies. Run each from the repo root with Node 20+.

| Script | Proves | Pass line |
|---|---|---|
| `check-core.mjs` | CORE.md size, headings, required rules, pointer table, CRLF, scope scan, catalog consistency (test: `node --test checks/check-core.test.mjs`) | `CORE OK` |
| `check-catalog.mjs` | catalog tables match the owner decisions and the machine (skills, plugins, agents, MCP, hooks) | `CATALOG OK` |
| `check-method.mjs` | method docs, templates, ROADMAP, CHANGELOG (CHANGELOG.md plus changelog/*.md archives, each under the size cap), evidence: headings, triggers, phrases, links, scope scan | `METHOD OK` |
| `check-skills.mjs` | every skill folder: frontmatter, description caps (512 bytes each, 5120 in total), size, CRLF, scope scan, excluded names, links; a skill with a `vendored:` frontmatter field also needs `license`, `source`, `LICENSE` and `NOTICE.md` (test: `node --test checks/check-skills.test.mjs`) | `SKILLS OK` |
| `check-hooks.mjs` | every hook folder under `hooks/`: a guard has a test, `onFailure: "block"` in the snippet and a forced-failure test case; any other hook has a `// class: advisory - <reason>` header line (test: `node --test checks/check-hooks.test.mjs`) | `HOOKS OK` |
| `check-auditor-prompts.mjs` | every auditor prompt (validator, finding-verifier, review-validator, critic, requesting-code-review code-reviewer) holds its required lines: finding schema, coverage, zero-findings wording, drop to a question, pre-report gate, blocker proof, prompt-injection defense, `kaizen-gate` block, project policy, verifier ledger mapping; the staged review on every producer but critic, which carries the blind-first review, its blind read order and its calibration line instead; skip style on every producer, on review-validator and on the judgment-day judge prompt; per-file rules for the recheck of skipped lenses, the risk panel with its path and added-line tiers, and the Codex brief; must-not-contain rules (no line in a producer or verifier prompt that sends an auditor to the feature document) (test: `node --test checks/check-auditor-prompts.test.mjs`) | `AUDITOR PROMPTS OK` |
| `check-prompts.mjs` | prompt lint, report mode: byte caps from `checks/prompt-lint.json` (with reasoned overrides) and the byte delta against `--base <ref>` (default HEAD when the root is a git work tree), retired or unknown model ids and history phrases, dead repo links, skill section order, skill description collisions, a lexical routing audit from `checks/routing-cases.json`; not wired into any hook or install step yet (test: `node --test checks/check-prompts.test.mjs`) | `PROMPTS OK`; findings print `PROMPTS WARN (<n> findings)` and exit 0; `--strict` exits 1 with findings; a usage error exits 2 |
| `check-functions.mjs` | the contract of the functions, `checks/functions.json`, agrees with the liveness map: ids F01 to F71, no missing or empty field, and every component in a function or in `support`; option `--root`; `--same <file>` also compares `state`, `components` and `support` with that file (test: `node --test checks/check-functions.test.mjs`) | `FUNCTIONS OK <n>`, plus `SAME <n>` with `--same`; a gap or a difference exits 1, a usage error exits 2 |
| `start-context.mjs` | what every session loads before the first word stays inside its budget: the input tokens of the first model call of each main session of the last 7 days, median per surface (`claude-desktop` 90000, every other 75000; a surface with fewer than 5 sessions is shown, not judged; sessions started from another one, `entrypointInherited`, are left out); option `--home` (test: `node --test checks/start-context.test.mjs`) | `START-CONTEXT OK`; over budget prints `START-CONTEXT OVER` and exits 1; a usage error or a transcripts folder that cannot be listed exits 2 |
| `liveness.mjs` | every Kaizen component is live: one line per component (OK, BROKEN, DORMANT, UNKNOWN, EXCEPTION), failing lines name their owner task from `~/.claude/kaizen/liveness-owners.json`; exceptions come only from `~/.claude/kaizen/liveness-exceptions.json` (component, a quoted owner sentence, an expiry date not before today; empty by default); options `--home --kaizen --items --since YYYY-MM-DD`, default window 7 days (test: `node --test checks/liveness.test.mjs`) | last line `liveness: N/M live, ...`, exit 1 on any BROKEN, DORMANT or UNKNOWN |
| `liveness-scan.mjs` | the transcript scan behind `liveness.mjs`: one event per action from the profiles' `projects` folders (test: `node --test checks/liveness-scan.test.mjs`, `--self-test`) | `SELF-TEST OK` |
| `schedule.mjs` | every built function of `schedule.json` ran in time: one line per function (OK, FOUND, FAILED, LATE, NEVER, WAITS), results read from `~/.claude/kaizen/state/schedule`; options `--home --ran` (test: `node --test checks/schedule.test.mjs`) | last line `SCHEDULE OK <n>` or `SCHEDULE RAN <n>`, exit 1 with `SCHEDULE OPEN <n>` |

```
node checks/check-core.mjs --strict [root]
node checks/check-catalog.mjs
node checks/check-method.mjs [root]
node checks/check-skills.mjs [folder ...]
node checks/check-hooks.mjs [root]
node checks/check-auditor-prompts.mjs [root]
node checks/check-prompts.mjs [root] [--base <ref>] [--strict]
node checks/start-context.mjs [--home <dir>]
node checks/schedule.mjs [--home <dir>] [--ran]
```
`check-core.mjs`, `check-method.mjs`, `check-hooks.mjs`, `check-auditor-prompts.mjs` and `check-prompts.mjs` take an optional positional repo root; it wins over `KAIZEN_ROOT`.
`schedule.mjs` counts a result dated up to 5 minutes ahead of the clock, because a clock can be corrected; one further ahead is `FAILED`.
Each other check exits 1 and prints a FAIL line on any failed check. `check-hooks.mjs` exits 3 when `hooks/settings.snippet.json` cannot be read.
`doctor.mjs` runs `liveness.mjs` as its `liveness` line, `start-context.mjs` as its `start-context` line (`MISSING` with no session to measure) and `schedule.mjs` as its `schedule` line: exit 4 when only liveness, the start context, the schedule or the project store failed (any other BROKEN item keeps exit 1; 4 wins over 3), and `tools/install/install.mjs` treats 4 like 3 (install exit 0, lines printed). A missing `checks/liveness.mjs` or `checks/schedule.mjs` is an ordinary BROKEN line (exit 1). No hook reads the liveness result.

Its `project-store` line reads the store of the hooks, scripts and skills of one project (`tools/project`), the one of `--user-home` when given, else of `--home`: `OK` with the counts of projects and items, or with none in this home; `BROKEN`, with one line per problem and what to do, for a store link that leads nowhere, a registry with a problem or missing beside items, a store inside a git tree or holding a git folder, an item that is not `ok`, an entry nobody recorded, or what a stopped write left and nothing changed for 10 minutes. While the lock of a write is under 10 minutes old, it leaves out what that write can cause: an item missing or changed, a leftover in `.work` and an unknown folder. It reads the store only, follows no link below it, and prints no path of a project.

`doctor.mjs` also prints `OK mcp-servers: <names>`: the names of the MCP servers in `<home>/.claude.json` (and `<dir>/.mcp.json` with `--project <dir>`), sorted, never a value; plugin servers are not listed. It is informational and changes no exit code; a file that cannot be read is named on the line.

`doctor.mjs --user-home <dir>` also counts the MCP servers of `<dir>/.claude.json`, at the lowest precedence, for presence only: no command of that file is looked up and such a server is never BROKEN. With it each tool line of a configured server, and each file that cannot be read, names the file by its path, and a required server found in no file names the user home that was read. Without it no other home is read. The project store is read from `<dir>` too, not from `--home`. `tools/install/install.mjs` passes it, without `--project`, for a `<project>/.claude` target whose tools layer did not run, so a required entry of the user config is not reported as not configured. No line the doctor prints holds a control character: each one is replaced by `?`.

## Liveness classes and closing rule
- The check closes when broken, dormant and unknown are all 0. Excepted, idle, idle-by-design and stale-trigger pass.
- An entry of `liveness-triggers.json` may carry `"class": "idle-by-design"` with a non-empty `"reason"`: live on a use in the window, else `IDLE-BY-DESIGN`. A failure counts only where this check reads one: a hook (budget deny, failed or timed-out `PreToolUse` run, not wired) and `tripwire` evidence (its verdicts). For every other part the class says only that no use is no fault: a failure of theirs is not seen here. Any other class, or no reason, fails the check.
- An entry may carry `"jobs"`, names of `schedule.json`: a job the daily runner reports as `ok` or `found` in its run line is a run of the component at that time, unless the line is dated more than 5 minutes ahead, beside what its evidence shows; an unknown name reads `UNKNOWN`.
- A `session` trigger with `mod-heartbeat` evidence is also covered by an older heartbeat of the same session, outside the window, when the session was prompted inside it.
- `STALE-TRIGGER`: every missed trigger is older than the kept run log and there is no run within `maxAgeDays`.
- The classified components are those needed only on demand (a tool, skill or agent that waits for its moment); their reason says when.
- A hook that no `PreToolUse` matcher covers, such as `memcheck-release` (`PostToolUse`), has the trigger `none` and is judged by its runs alone.
- A classified entry that is malformed or has an invalid setting, a classified hook whose `settings.json` cannot be read, or one whose failure sources cannot be fully read with no failure kept, reads `UNKNOWN`, as without the class.

## Liveness evidence
- A call found in two transcript files (a copy of a session keeps the session and call ids), of one profile or of both, counts once, for triggers and for failures.
- A session that no run, guard, instruction or tripwire log line names ran without the Kaizen hooks (another engine, a scratch profile; a line of the turns command, component `turns`, is no such line, since any session can run it): it gives no triggers, and the summary says how many sessions ran no Kaizen hook. A session with any such line still owes every run, and a recorded failure still counts. A session is not left out when its lines could have rotated away (the run log of its profile starts after its first event, or there is none) or when one of those logs cannot be read in full. If the hooks stop writing everywhere, the count rises and the components turn `DORMANT` once their last run is older than `maxAgeDays`.
- A declined or skipped call (the error result is exactly the harness's message) is `rejected`: it never ran.
- An unanswered call with no run line is a trigger only once it is 600 s old: before that its hooks may still be waiting.
- Reading a skill's own `skills/<name>/SKILL.md` is not counted as use, because a session that audits or cites a skill reads it too: the line only ends in `(read D)`, not shown for a transcript that reads four or more skills or edits any file of one.
- The default and the `.claude-worker` profiles are read and merged (the scan too, without `--projects`); two are named in the summary. A hook failure or matcher follows the settings of the profile that produced it; for a session found in both, its triggers and failures take the stricter of the two, log start included (`profile ambiguous`); wiring, exceptions and owners follow the default one. Evidence matched by session and time (a request and its skill call, a launch and its run) is accepted from either copy of such a session, so a session copied into the other profile and continued there can cover a trigger that one copy alone would leave open.
- A hook time-out is no failure when the run logs show that every hook of its call answered within 15 s: the component line and the summary count it as answered in time and counted late by the harness. A hook that hangs after it wrote its line is counted there too and is not seen as a failure.

## Environment overrides
- `KAIZEN_ROOT`: repo root (default: parent of `checks/`). Use it to test a copy.
- `KAIZEN_CATALOG_DIR`: catalog folder (default: `<root>/catalog`).
- `KAIZEN_THIRD_PARTY_JSON`: path to an external third-party skills list. Enables the own-vs-third-party comparison in `check-catalog.mjs`. Unset: prints `SKIP third-party comparison (set KAIZEN_THIRD_PARTY_JSON)` and continues. Set but missing, empty or invalid: FAIL.
- `KAIZEN_PLUGINS_JSON`: companion plugins list, required when the comparison is enabled (default `<list dir>/../config/claude/plugins.json`). Missing or invalid: FAIL.
- `KAIZEN_ALLOW_NO_PRIVATE_TERMS=1`: run without the private-terms file (see below).

`check-catalog.mjs` also reads `~/.claude` (skills, agents, settings, `.claude.json`), so it only passes on a machine set up as the catalog describes.

## Private terms
Company, client and person names must not appear in the repo, so the name scan loads them at run time from `checks/private-terms.local.txt`: one term per line, `#` comments, case-insensitive substring match. The file is git-ignored on purpose; each owner keeps their own. `check-core`, `check-method` and `check-skills` FAIL (`private-terms.local.txt missing or empty`) when it is missing or has no terms, so a fresh clone never passes a weaker scan unnoticed. Set `KAIZEN_ALLOW_NO_PRIVATE_TERMS=1` to print `NOTE no private-terms.local.txt: name scan uses generic patterns only` and run only the generic scans (emails, secrets, drive-letter and home paths, internal ids, private workspace paths).
