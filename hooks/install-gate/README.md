# install-gate
PreToolUse guard for `Bash` and `PowerShell` (`tool_input.command`). Nothing third-party is installed before it was scanned, reviewed by someone who did not fetch it, and checked against what is already installed. It parses the command with `hooks/lib/shell-parse.mjs` (so `bash -c`, `powershell -Command` and `cmd /c` are read too), reads scan receipts, and never runs anything. It runs in log mode until the owner sets it to `enforce` in `guards.json` (see `hooks/lib/README.md`). CRITICAL is the exception: it is denied in every mode.

## What it does
- `claude plugin marketplace add` is allowed: it only clones the marketplace into `<profile>/plugins/marketplaces/<name>`; nothing is enabled.
- `claude plugin install <plugin>@<marketplace>` is allowed when the plugin folder inside that clone (the `source` in the marketplace's `.claude-plugin/marketplace.json`, a `./` path) has a scan receipt for its **current** content (the digest is computed again on every call), an inventory entry with the decision `install`, a review by `validator`, and status PASS. WARN also needs the main-thread hatch `install-warn`. Receipts come from `tools/skill-scan` (profile = the parent of the guard home).
- `claude plugin update` (with or without `<plugin>@<marketplace>`) is denied under `install-unscanned`: an update pulls new code that no receipt has seen. The `Recover:` line says to refresh the clone (`claude plugin marketplace update <marketplace>`), scan, review, then `claude plugin install <plugin>@<marketplace>`.
- `npx skills add`, `git clone` into a skills or agents folder, and `cp`, `Copy-Item`, `mv`, `rsync`, `xcopy`, `robocopy` into one are denied. A skills or agents folder is `<profile>/skills`, `<profile>/agents`, or any `.claude/skills|agents` or `.agents/skills|agents`. The way in is the quarantine flow: `git clone` into `~/.claude/kaizen/quarantine/<name>`, scan, review, inventory, then `node tools/skill-scan/promote.mjs <folder> <target>` (atomic copy, refuses when the content changed after the review).
- `tools/skill-scan` (`skill-scan.mjs`, `promote.mjs`) is loaded only for a command with `claude plugin install`, so every other command starts without reading it. If it cannot be loaded, an install command ends as an infrastructure failure (exit 1, blocked by `onFailure`), never as an allow.

## Rules
Each rule name is also the name a hatch uses: `# kaizen-allow <rule>: <reason>` on the first line (main thread only). Every deny carries a `Recover:` line with the next step.

| Rule | Denies | Hatch |
| --- | --- | --- |
| `install-critical` | the receipt status is CRITICAL | none, no allowlist, denied in every mode |
| `install-unscanned` | no receipt for the plugin's current content (never scanned, or it changed), an unreadable receipt, `--marketplace` (clone and install in one step), a plugin not named `<plugin>@<marketplace>`, a marketplace that is not added, a plugin not listed, a source outside the clone (`github`, `url`, a path that leaves it), any `claude plugin update` | none |
| `install-no-inventory` | the receipt has no inventory entry, or its decision is `reuse` | none |
| `install-no-review` | no review by `validator` on the receipt | none |
| `install-warn` | status WARN | main thread, reason must quote the owner in double quotes |
| `skill-install-direct` | `npx skills add`, a clone or a copy straight into a skills or agents folder (also one whose destination keeps an unexpanded variable next to a `skills` or `agents` segment); `ask` for a command line the gate cannot read (an unreadable wrapper) only when its words show an install shape: the `claude` program or `claude plugin install`, a skills package add (`npx skills add`), or a copy or clone into a `.claude` or `.agents` skills or agents folder; a line with an expansion (`$`, a backtick, `%VAR%`) is not read this way and asks whenever its text mentions `claude`, `plugin`, `skills` or `agents` | main thread, reason must quote the owner in double quotes |

## Behavior notes
- Relative targets are resolved against the input's `cwd`, followed through `cd` / `pushd` / `Set-Location` / `sl` with a literal argument, also inside `bash -c`, `sh -c` and `-Command` (a wrapper starts from its caller's folder and leaves it unchanged for what follows; a `cd` in a `( )` group or a pipeline at the top level is not followed). A destination that cannot be resolved (a variable the gate does not expand, such as `$X`, `${X}`, `%X%`, `$env:X`, or a relative path after a `cd` it could not resolve) is denied when one of its path segments is `skills` or `agents`, and skipped otherwise. PowerShell colon-bound parameters (`-Destination:<path>`, `-Path:<path>`, `-LiteralPath:<path>`) are read like the space form.
- The digest hashes every file of the plugin folder, so a marketplace whose plugin is the clone root costs the time to read the clone (about 2 s for a 70 MB clone); the rule budget is 14 s.
- Deliberate limits: `claude plugin enable`, `curl -o` or `tar -x` into a skills folder, and `ln` are not covered here. An unreadable wrapper (`sudo`, `xargs`, `timeout`, `Start-Process`, ...) whose words show an install shape (see `skill-install-direct`) is answered `ask` under `skill-install-direct` (`would-ask` in log mode), with the quarantine flow in the `Recover:` line; one that shows none, even when its text mentions `claude` or `agents`, is left alone unless it has an expansion (then any such word asks). A command that builds its path at run time is not seen.

## Test
`node --test hooks/install-gate/install-gate.test.mjs` (receipts are made with the real `skill-scan` in a temp profile; the real profile is never touched). The promote side: `node --test tools/skill-scan/promote.test.mjs`.
