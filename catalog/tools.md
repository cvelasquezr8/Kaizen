# Tools catalog

Information only: small generic helper tools used in the way of working. Described without company data. Nothing here installs anything.
Evidence date: 2026-12-04 (767 transcripts, last 60 days). Use = what was measured; "not measured" means no count was taken.

| Name | Source | When to use | How | Use (2026-12-04) | Decision | Why |
| --- | --- | --- | --- | --- | --- | --- |
| `codex-audit` | own. current: script in the private workspace tools folder; planned: Kaizen tools/codex-audit (rewrite); not published yet | Second auditor at the end of every task: runs Codex read-only against the diff. | Shell script called with the `codex exec` arguments; falls back to a second account when the first is out of quota. Copy it from Kaizen tools/codex-audit once published | Not measured | keep | Gives the second independent audit without editing anything. |
| `finding-verifier` | own. current: ~/.claude/agents/finding-verifier.md; planned: Kaizen agents/finding-verifier.md (rewrite); not published yet | After both audits: verifies the serious findings in one batch, starting from "this is false". | Agent tool, subagent_type `finding-verifier` (same agent as in agents.md). Copy the file into ~/.claude/agents/ once published | 149 agent calls | keep | Only confirmed findings reopen a task. |
| `memcheck` | own. published: Kaizen tools/memcheck; installed copy: none yet | Before heavy work: test suites, builds, subagent launches; checks free memory and can kill orphan processes on request. | Command: `node tools/memcheck/memcheck.mjs --need <GB>`; `--kill-orphans` to clean up. Exit 0 OK, 2 LOW. Install: see hooks/README.md | Run by hand 547 times | keep | Prevents the machine running out of memory. |
| `watchdog` | own. published: Kaizen tools/watchdog; installed copy: none yet | After starting a background subagent: detects a stalled one by transcript growth. | Command: `node tools/watchdog/watchdog.mjs <transcript> --stall <seconds> --every <seconds> [extra paths]`; exits 2 with a STALLED message. Install: see hooks/README.md | Run by hand 472 times | keep | A stalled background agent never reports by itself. |
| `item-context` | workspace-owned, not part of Kaizen | When a work item is named in a prompt: injects its latest handoff, status and last log entries. | cross-reference: see hooks.md | Fires on every prompt | keep | Lets a new session resume an item without asking. |
| `db read-only helper` | own. current: script in the private workspace tools folder; planned: Kaizen tools/db-read-only-helper (rewrite); not published yet | Any query to the development database: SELECT-only, inside a read-only transaction. | Node script with `ping`, `sql` and `file` commands; credentials come from user environment variables. Copy it from Kaizen tools/db-read-only-helper once published | Not measured | keep | Safe database access with no credentials in chat or files. |

Project-specific tools stay in their project, out of Kaizen.
